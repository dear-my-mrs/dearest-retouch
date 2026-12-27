"""NovelAI API 연동 찐빠보정 (마스크 인페인트 / 부분 i2i).
- 원본 PNG/WebP 메타데이터에서 NAI 프롬프트·UC·시드 자동 추출
- 칠한 마스크 주변만 자동으로 64배수(최대 1024px, Opus 무료 범위)로 잘라 인페인트 후
  원본 해상도에 부드럽게 합성 (전체 이미지 모드도 선택 가능)
- API 키는 프로그램\\nai_key.txt 에 로컬 보관 (깃허브 제외)"""
import base64
from collections import OrderedDict
import gzip
import hashlib
import io
import json
import math
import os
import random
import shutil
import threading
import time
import urllib.error
import urllib.request
import uuid
import zipfile
import numpy as np
import cv2
from PIL import Image, ImageOps

HERE = os.path.dirname(os.path.abspath(__file__))
KEY_FILE = os.path.join(HERE, 'nai_key.txt')

GEN_URL = 'https://image.novelai.net/ai/generate-image'
SUB_URL = 'https://image.novelai.net/user/subscription'

MODELS = [
    {'id': 'nai-diffusion-5-full', 'name': 'NAI V5 Full (최신)', 'v4': True, 'inpaint': 'nai-diffusion-5-full-inpainting'},
    {'id': 'nai-diffusion-5-curated', 'name': 'NAI V5 Curated', 'v4': True, 'inpaint': 'nai-diffusion-5-curated-inpainting'},
    {'id': 'nai-diffusion-4-5-full', 'name': 'NAI V4.5 Full', 'v4': True, 'inpaint': 'nai-diffusion-4-5-full-inpainting'},
    {'id': 'nai-diffusion-4-5-curated', 'name': 'NAI V4.5 Curated', 'v4': True, 'inpaint': 'nai-diffusion-4-5-curated-inpainting'},
    {'id': 'nai-diffusion-4-full', 'name': 'NAI V4 Full', 'v4': True, 'inpaint': 'nai-diffusion-4-full-inpainting'},
    {'id': 'nai-diffusion-4-curated-preview', 'name': 'NAI V4 Curated', 'v4': True, 'inpaint': 'nai-diffusion-4-curated-inpainting'},
    {'id': 'nai-diffusion-3', 'name': 'NAI V3', 'v4': False, 'inpaint': 'nai-diffusion-3-inpainting'},
]
MODEL_MAP = {m['id']: m for m in MODELS}

DEFAULT_UC = (
    'lowres, {bad}, error, fewer, extra, missing, worst quality, jpeg artifacts, '
    'bad quality, watermark, unfinished, displeasing, chromatic aberration, signature, '
    'extra digits, artistic error, username, scan, [abstract], bad anatomy, bad hands'
)


def load_key():
    try:
        if os.path.exists(KEY_FILE):
            tok = open(KEY_FILE, encoding='utf-8').read().strip()
            if tok:
                return tok
    except Exception:
        pass
    try:
        keys_json = os.path.join(HERE, 'nai_keys.json')
        if os.path.exists(keys_json):
            items = json.load(open(keys_json, encoding='utf-8'))
            if isinstance(items, list):
                for it in items:
                    if isinstance(it, dict) and it.get('enabled', True) and str(it.get('token') or '').strip():
                        return str(it['token']).strip()
                for it in items:
                    if isinstance(it, dict) and str(it.get('token') or '').strip():
                        return str(it['token']).strip()
    except Exception:
        pass
    return ''


def save_key(key):
    key = (key or '').strip()
    if not key:
        try:
            if os.path.exists(KEY_FILE):
                os.remove(KEY_FILE)
        except Exception:
            pass
        return True
    with open(KEY_FILE, 'w', encoding='utf-8') as f:
        f.write(key)
    return True


def has_key():
    return bool(load_key())


V5_COST_A = 2.951823174884865e-6
V5_COST_B = 5.753298233447344e-7
V5_COST_MULT = 1.5
V5_BATTERY_1PCT_UNITS = 500.0  # Opus V5 배터리 1%당 연산량 예산 (832x1216 28스텝 High ≈ 17.3장, Medium ≈ 29.9장)


def estimate_v5_images(
    total_percent,
    anlas=0,
    tier_num=3,
    active=True,
    has_battery=True,
    is_negative=False,
    width=832,
    height=1216,
    steps=28,
    effort='high',
    strength=1.0,
):
    """특정 해상도·스텝·Effort 기준 NAI V5 무료 배터리 생성 가능 장수 및 Anlas 추가 생성 가능 장수 계산."""
    eff = str(effort or 'high').strip().lower()
    steps_eff = 14 if eff == 'medium' else max(1, min(50, int(steps or 28)))
    w = max(256, int(width or 832))
    h = max(256, int(height or 1216))
    pixels = w * h
    str_f = max(0.01, min(1.0, float(strength if strength is not None else 1.0)))

    base_v4 = (V5_COST_A * pixels) + (V5_COST_B * pixels * steps_eff)
    v5_units = max(1.5, base_v4 * V5_COST_MULT * str_f)
    anlas_per_img = max(2, int(math.ceil(v5_units)))

    opus_free_eligible = (int(tier_num or 0) == 3) and bool(active) and bool(has_battery) and (pixels <= 1048576) and (steps_eff <= 28)
    pct = 0.0 if is_negative else max(0.0, float(total_percent or 0.0))

    if opus_free_eligible and pct > 0.0:
        free_imgs = int((pct * V5_BATTERY_1PCT_UNITS) // v5_units)
    else:
        free_imgs = 0

    anlas_i = max(0, int(anlas or 0))
    anlas_imgs = anlas_i // anlas_per_img if anlas_per_img > 0 else 0
    return {
        'freeImages': free_imgs,
        'anlasImages': anlas_imgs,
        'totalImages': free_imgs + anlas_imgs,
        'anlasPerImage': anlas_per_img,
        'opusFreeEligible': opus_free_eligible,
        'pctPerImage': round(v5_units / V5_BATTERY_1PCT_UNITS, 4),
    }


def test_connection(key=None):
    """API 토큰 유효성, 잔여 Anlas 및 NAI V5 배터리(생성 가능 장수) 확인."""
    tok = (key or load_key()).strip()
    if not tok:
        return dict(ok=False, error='API 토큰이 비어 있어요.')
    req = urllib.request.Request(
        SUB_URL,
        headers={
            'Authorization': f'Bearer {tok}',
            'User-Agent': 'Dearest-Retouch/2.7',
            'Accept': 'application/json',
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            data = json.loads(r.read().decode('utf-8'))
        tier = int(data.get('tier', 0) or 0)
        active = bool(data.get('active', tier > 0))
        tier_name = {0: 'Free', 1: 'Tablet', 2: 'Scroll', 3: 'Opus'}.get(tier, f'Tier {tier}')
        if tier > 0 and not active:
            tier_name = f'{tier_name} (만료)'
        steps = data.get('trainingStepsLeft') or {}
        fixed_anlas = int(steps.get('fixedTrainingStepsLeft', 0) or 0)
        paid_anlas = int(steps.get('purchasedTrainingSteps', 0) or 0)
        anlas = fixed_anlas + paid_anlas

        usage = data.get('usage') if isinstance(data.get('usage'), dict) else None
        has_battery = bool(tier == 3 and active)
        if usage is not None:
            is_neg = bool(usage.get('isNegative', False))
            raw_pct = float(usage.get('percent', 0) or 0)
            extra_pct = max(0.0, float(usage.get('purchasedPercent', 0) or 0))
            base_pct = 0.0 if is_neg else max(0.0, raw_pct)
            total_pct = 0.0 if is_neg else (base_pct + extra_pct)
            sec_per_pct = int(usage.get('timeUntilNextPercent', 0) or 0)
        elif has_battery:
            is_neg = False
            base_pct = 100.0
            extra_pct = 0.0
            total_pct = 100.0
            sec_per_pct = 0
        else:
            is_neg = False
            base_pct = 0.0
            extra_pct = 0.0
            total_pct = 0.0
            sec_per_pct = 0

        daily_refill = round(86400.0 / sec_per_pct, 1) if (has_battery and sec_per_pct > 0) else 0.0
        sec_to_full = int(max(0.0, 100.0 - base_pct) * sec_per_pct) if (has_battery and sec_per_pct > 0 and base_pct < 100.0 and not is_neg) else 0

        est_high = estimate_v5_images(
            total_pct, anlas=anlas, tier_num=tier, active=active,
            has_battery=has_battery, is_negative=is_neg,
            width=832, height=1216, steps=28, effort='high',
        )
        est_med = estimate_v5_images(
            total_pct, anlas=anlas, tier_num=tier, active=active,
            has_battery=has_battery, is_negative=is_neg,
            width=832, height=1216, steps=14, effort='medium',
        )
        fmt_pct = lambda v: (round(v, 1) if (v % 1) else int(v))
        v5 = dict(
            hasBattery=has_battery,
            tierNum=tier,
            active=active,
            percent=fmt_pct(base_pct),
            purchasedPercent=fmt_pct(extra_pct),
            totalPercent=fmt_pct(total_pct),
            isNegative=is_neg,
            secPerPercent=sec_per_pct,
            dailyRefill=daily_refill,
            secToFull=sec_to_full,
            freeHigh=est_high['freeImages'],
            freeMedium=est_med['freeImages'],
            anlasHigh=est_high['anlasImages'],
            anlasMedium=est_med['anlasImages'],
            totalHigh=est_high['totalImages'],
            totalMedium=est_med['totalImages'],
        )
        return dict(
            ok=True,
            tier=tier_name,
            tierNum=tier,
            active=active,
            anlas=anlas,
            fixedAnlas=fixed_anlas,
            paidAnlas=paid_anlas,
            v5=v5,
        )
    except urllib.error.HTTPError as e:
        if e.code == 401:
            return dict(ok=False, error='토큰이 올바르지 않거나 만료됐어요 (401).')
        msg = ''
        try:
            msg = e.read().decode('utf-8', 'ignore')[:200]
        except Exception:
            pass
        return dict(ok=False, error=f'서버 오류 ({e.code})' + (f': {msg}' if msg else ''))
    except Exception as e:
        return dict(ok=False, error=f'연결 실패: {e}')


def _decode_exif_comment(val):
    """EXIF UserComment(0x9286) bytes/str 디코딩 (ASCII/UNICODE/UTF-8/UTF-16 대응)."""
    if isinstance(val, str):
        return val.lstrip('\x00').strip()
    if not isinstance(val, (bytes, bytearray)):
        return ''
    b = bytes(val)
    if b.startswith(b'ASCII\x00\x00\x00'):
        return b[8:].decode('utf-8', 'ignore').strip('\x00').strip()
    if b.startswith(b'UNICODE\x00'):
        payload = b[8:]
        for enc in ('utf-16-be', 'utf-16-le', 'utf-8'):
            try:
                s = payload.decode(enc)
                if '{' in s or ',' in s:
                    return s.strip('\x00').strip()
            except Exception:
                pass
        return payload.decode('utf-8', 'ignore').strip('\x00').strip()
    return b.decode('utf-8', 'ignore').strip('\x00').strip()


def _extract_stealth_meta(im):
    """NAI Stealth PNG/WebP (RGBA 알파 채널 LSB에 숨겨진 stealth_pngcomp/stealth_pnginfo) 추출."""
    if im.mode != 'RGBA':
        return None
    try:
        arr = np.asarray(im)
        bits = (arr[:, :, 3].T.reshape(-1) & 1)
        if bits.size < 160:
            return None
        hdr = np.packbits(bits[:120]).tobytes()
        if hdr == b'stealth_pngcomp':
            compressed = True
        elif hdr == b'stealth_pnginfo':
            compressed = False
        else:
            return None
        bit_len = int.from_bytes(np.packbits(bits[120:152]).tobytes(), 'big')
        if bit_len <= 0 or 152 + bit_len > bits.size or bit_len > 8 * 4 * 1024 * 1024:
            return None
        raw = np.packbits(bits[152:152 + bit_len]).tobytes()
        if compressed:
            raw = gzip.decompress(raw)
        return json.loads(raw.decode('utf-8', 'ignore'))
    except Exception:
        return None


def _parse_nai_dict(j, out):
    """NAI 메타데이터 JSON(단일 또는 {'Comment': '{...}', 'Description': ...} 래퍼)에서 필드 추출."""
    if not isinstance(j, dict):
        return
    # 래퍼 형태 (WebP EXIF UserComment / Stealth PNG Info)
    if 'Comment' in j or 'Description' in j:
        desc = j.get('Description')
        if isinstance(desc, str) and desc.strip() and not out['prompt']:
            out['prompt'] = desc.strip()
        src = j.get('Source') or j.get('Software') or ''
        if isinstance(src, str) and src and not out['model']:
            out['model'] = src.strip()
        cm = j.get('Comment')
        if isinstance(cm, str) and cm.strip():
            try:
                _parse_nai_dict(json.loads(cm), out)
            except Exception:
                pass
        elif isinstance(cm, dict):
            _parse_nai_dict(cm, out)
        return

    # 실제 NAI 파라미터 JSON (베이스 프롬프트와 캐릭터 프롬프트를 정확히 분리!)
    v4p = (j.get('v4_prompt') or {}).get('caption') or {}
    base_p = v4p.get('base_caption') or j.get('prompt') or ''
    if str(base_p).strip():
        out['prompt'] = str(base_p).strip()

    v4n = (j.get('v4_negative_prompt') or {}).get('caption') or {}
    base_uc = v4n.get('base_caption') or j.get('uc') or j.get('negative_prompt') or ''
    if str(base_uc).strip():
        out['uc'] = str(base_uc).strip()

    raw_cp = v4p.get('char_captions') or []
    raw_cn = v4n.get('char_captions') or []
    if raw_cp and not out['chars']:
        chars = []
        for idx, c in enumerate(raw_cp):
            if not isinstance(c, dict):
                continue
            cp_txt = str(c.get('char_caption', '')).strip()
            cu_txt = ''
            if idx < len(raw_cn) and isinstance(raw_cn[idx], dict):
                cu_txt = str(raw_cn[idx].get('char_caption', '')).strip()
            centers = c.get('centers') or []
            cx, cy = 0.5, 0.5
            if centers and isinstance(centers[0], dict):
                try:
                    cx = float(centers[0].get('x', 0.5))
                    cy = float(centers[0].get('y', 0.5))
                except Exception:
                    pass
            if cp_txt or cu_txt:
                chars.append(dict(prompt=cp_txt, uc=cu_txt, x=round(cx, 3), y=round(cy, 3)))
        out['chars'] = chars

    if j.get('seed') is not None and out['seed'] is None:
        try:
            out['seed'] = int(j['seed'])
        except Exception:
            pass
    if j.get('steps') is not None and out['steps'] is None:
        try:
            out['steps'] = int(j['steps'])
        except Exception:
            pass
    if j.get('scale') is not None and out['scale'] is None:
        try:
            out['scale'] = float(j['scale'])
        except Exception:
            pass
    if j.get('model_name') and not out['model']:
        out['model'] = str(j['model_name']).strip()


def _extract_meta_single(path):
    """단일 이미지 파일에서 NAI PNG/WebP/JPG 및 Stealth PNG Info 추출."""
    out = dict(prompt='', uc='', chars=[], seed=None, steps=None, scale=None, model=None)
    try:
        with Image.open(path) as im:
            info = im.info or {}

            # 1) PNG 텍스트 청크 (Comment / Description / Source)
            desc = info.get('Description') or ''
            comment = info.get('Comment') or ''
            source = info.get('Source') or ''
            if isinstance(desc, bytes):
                desc = desc.decode('utf-8', 'ignore')
            if isinstance(comment, bytes):
                comment = comment.decode('utf-8', 'ignore')
            if isinstance(source, bytes):
                source = source.decode('utf-8', 'ignore')
            if source and not out['model']:
                out['model'] = source.strip()
            if desc and not out['prompt']:
                out['prompt'] = desc.strip('\x00').strip()
            if comment:
                try:
                    _parse_nai_dict(json.loads(comment), out)
                except Exception:
                    pass

            # 2) WebP / JPEG EXIF (Exif SubIFD UserComment 0x9286 + ImageDescription 0x010e)
            if not out['prompt'] or not out['uc'] or not out['chars']:
                try:
                    exif = im.getexif()
                except Exception:
                    exif = None
                if exif:
                    if not out['model'] and exif.get(0x0131):
                        out['model'] = str(exif.get(0x0131)).strip('\x00').strip()
                    candidates = []
                    try:
                        sub = exif.get_ifd(0x8769)
                        if sub and 0x9286 in sub:
                            candidates.append(_decode_exif_comment(sub[0x9286]))
                    except Exception:
                        pass
                    if 0x9286 in exif:
                        candidates.append(_decode_exif_comment(exif[0x9286]))
                    for txt in candidates:
                        if txt and '{' in txt:
                            try:
                                _parse_nai_dict(json.loads(txt[txt.index('{'):]), out)
                            except Exception:
                                pass
                    if not out['prompt'] and 0x010e in exif:
                        img_desc = _decode_exif_comment(exif[0x010e])
                        if img_desc:
                            out['prompt'] = img_desc

            # 3) A1111 / WebUI parameters 텍스트 청크 폴백
            if not out['prompt'] and info.get('parameters'):
                p_txt = info['parameters']
                if isinstance(p_txt, bytes):
                    p_txt = p_txt.decode('utf-8', 'ignore')
                parts = str(p_txt).split('\nNegative prompt:', 1)
                out['prompt'] = parts[0].strip()
                if len(parts) > 1:
                    uc_rest = parts[1].split('\nSteps:', 1)
                    out['uc'] = uc_rest[0].strip()

            # 4) NAI Stealth PNG/WebP Info (알파 채널 LSB — EXIF/청크가 날아간 파일도 복구!)
            if not out['prompt'] or not out['uc'] or not out['chars']:
                st = _extract_stealth_meta(im)
                if st:
                    _parse_nai_dict(st, out)
    except Exception:
        pass
    return out


def _find_backup_meta(path):
    """보정/찐빠보정 저장 시 메타데이터가 빠진 파일이면 같은 폴더 '이전\\' 백업에서 원본 NAI 메타를 자동 복구."""
    try:
        folder = os.path.dirname(os.path.abspath(path))
        bk_root = os.path.join(folder, '이전')
        if not os.path.isdir(bk_root):
            return None
        stem = os.path.splitext(os.path.basename(path))[0]
        base_stem = strip_copy_suffix(stem)
        cands = []
        for r, _, fs in os.walk(bk_root):
            for f in fs:
                low = f.lower()
                if not low.endswith(('.png', '.webp', '.jpg', '.jpeg')):
                    continue
                fstem = os.path.splitext(f)[0]
                if (
                    fstem == stem
                    or fstem.startswith(stem + '_')
                    or fstem == base_stem
                    or fstem.startswith(base_stem + '_')
                    or fstem.startswith(base_stem + ' (')
                ):
                    cands.append(os.path.join(r, f))
        if not cands:
            return None
        # 가장 오래된 백업(=최초 NAI 원본에 가장 가까움)부터 탐색
        cands.sort(key=lambda p: (0 if os.path.splitext(os.path.basename(p))[0] in (stem, base_stem) else 1, os.path.getmtime(p)))
        best = None
        for cp in cands:
            m = _extract_meta_single(cp)
            if m.get('chars'):
                m['from_backup'] = True
                return m
            if best is None and m.get('prompt'):
                m['from_backup'] = True
                best = m
        return best
    except Exception:
        return None


def extract_meta(path):
    """NAI 원본 PNG/WebP/JPG 및 Stealth PNG Info 추출 (메타 누락 시 '이전\\' 백업에서 자동 복구)."""
    out = _extract_meta_single(path)
    if not out.get('chars') and not out.get('prompt'):
        bk = _find_backup_meta(path)
        if bk:
            return bk
    elif not out.get('chars'):
        bk = _find_backup_meta(path)
        if bk and bk.get('chars'):
            out['chars'] = bk['chars']
            if not out.get('uc') and bk.get('uc'):
                out['uc'] = bk['uc']
            out['from_backup'] = True
    return out


def _round64(v, lo=256, hi=1024):
    return max(lo, min(hi, int(round(v / 64.0)) * 64))


def _fit_opus_size(w, h, max_pixels=1048576):
    """64의 배수이면서 max_pixels(Opus 무료 상한 1024×1024) 이하로 비율 유지 리사이즈 크기 계산."""
    scale = min(1.0, (max_pixels / max(1, w * h)) ** 0.5)
    tw = max(256, int((w * scale) // 64) * 64)
    th = max(256, int((h * scale) // 64) * 64)
    while tw * th > max_pixels:
        if tw >= th and tw > 256:
            tw -= 64
        elif th > 256:
            th -= 64
        else:
            break
    return tw, th


def _b64_png(im):
    buf = io.BytesIO()
    im.save(buf, 'PNG')
    return base64.b64encode(buf.getvalue()).decode('ascii')


_REF_CACHE = OrderedDict()
_REF_LOCK = threading.Lock()
VALID_REF_MODES = (
    'character&style',
    'character',
    'style',
    'outfit',
    'costume',
    'character_mainoutfit',
    'character&style_anyoutfit',
)


def _build_director_v5_buckets():
    portrait = []
    for h in range(4096, 1023, -64):
        w = (1048576 // (h * 64)) * 64
        portrait.append((w, h))
    landscape = [(h, w) for (w, h) in reversed(portrait[:-1])]
    return tuple(portrait + landscape)


_DIRECTOR_V5_BUCKETS = _build_director_v5_buckets()


def _fit_reference_canvas(im, is_v5=False):
    """NovelAI Precise Reference 모델별 공식 규격 전처리:
    - V5: ~1MP 64배수 종횡비 버킷(1216×832, 832×1216, 1024×1024 등)에 검은 여백 없이 중앙 맞춤(cover)
    - V4.5: 공식 3종 규격(1024×1536 / 1536×1024 / 1472×1472)에 비율 유지 검은 여백 패딩(contain)"""
    if im.mode in ('RGBA', 'LA') or (im.mode == 'P' and 'transparency' in im.info):
        rgba = im.convert('RGBA')
        bg = Image.new('RGBA', rgba.size, (0, 0, 0, 255))
        rgb = Image.alpha_composite(bg, rgba).convert('RGB')
    else:
        rgb = im.convert('RGB')

    w, h = rgb.size
    if w <= 0 or h <= 0:
        raise ValueError('유효하지 않은 레퍼런스 이미지 크기')
    ratio = w / float(h)

    if is_v5:
        log_r = math.log(ratio)
        bw, bh = min(
            _DIRECTOR_V5_BUCKETS,
            key=lambda wh: abs(log_r - math.log(wh[0] / float(wh[1]))),
        )
        if (w, h) == (bw, bh):
            return rgb
        scale = max(bw / float(w), bh / float(h))
        sw = max(bw, int(round(w * scale)))
        sh = max(bh, int(round(h * scale)))
        resized = rgb if (sw, sh) == (w, h) else rgb.resize((sw, sh), Image.LANCZOS)
        left = (sw - bw) // 2
        top = (sh - bh) // 2
        return resized.crop((left, top, left + bw, top + bh))

    cw, ch = min(
        ((1024, 1536), (1536, 1024), (1472, 1472)),
        key=lambda wh: abs(wh[0] / float(wh[1]) - ratio),
    )
    if (w, h) == (cw, ch):
        return rgb

    scale = min(cw / float(w), ch / float(h))
    nw = max(1, min(cw, int(round(w * scale))))
    nh = max(1, min(ch, int(round(h * scale))))
    resized = rgb if (nw, nh) == (w, h) else rgb.resize((nw, nh), Image.LANCZOS)
    canvas = Image.new('RGB', (cw, ch), (0, 0, 0))
    canvas.paste(resized, ((cw - nw) // 2, (ch - nh) // 2))
    return canvas


def prepare_reference_b64(src, is_v5=False):
    """파일 경로 / dataURL / base64 / PIL.Image -> 모델별 공식 규격 PNG base64 문자열 (LRU 캐시 적용)."""
    if src is None:
        return None
    if isinstance(src, Image.Image):
        return _b64_png(_fit_reference_canvas(ImageOps.exif_transpose(src), is_v5=is_v5))

    s = str(src).strip()
    if not s:
        return None
    vtag = 'v5' if is_v5 else 'v45'

    # 1) 로컬 파일 경로
    if len(s) < 1024 and not s.startswith('data:') and os.path.isfile(s):
        norm_p = os.path.normpath(s)
        st = os.stat(norm_p)
        ckey = ('file', vtag, os.path.normcase(norm_p), st.st_mtime_ns, st.st_size)
        with _REF_LOCK:
            hit = _REF_CACHE.get(ckey)
            if hit:
                _REF_CACHE.move_to_end(ckey)
                return hit
        with Image.open(norm_p) as raw_im:
            im = ImageOps.exif_transpose(raw_im)
            b64 = _b64_png(_fit_reference_canvas(im, is_v5=is_v5))
        with _REF_LOCK:
            _REF_CACHE[ckey] = b64
            while len(_REF_CACHE) > 24:
                _REF_CACHE.popitem(last=False)
        return b64

    # 2) data:image/...;base64,... 또는 순수 base64 문자열
    raw_b64 = s.split(',', 1)[1].strip() if (s.startswith('data:') and ',' in s) else s
    ckey = ('b64', vtag, hashlib.md5(raw_b64.encode('ascii', 'ignore')).hexdigest())
    with _REF_LOCK:
        hit = _REF_CACHE.get(ckey)
        if hit:
            _REF_CACHE.move_to_end(ckey)
            return hit
    raw_bytes = base64.b64decode(raw_b64)
    with Image.open(io.BytesIO(raw_bytes)) as raw_im:
        im = ImageOps.exif_transpose(raw_im)
        b64 = _b64_png(_fit_reference_canvas(im, is_v5=is_v5))
    with _REF_LOCK:
        _REF_CACHE[ckey] = b64
        while len(_REF_CACHE) > 24:
            _REF_CACHE.popitem(last=False)
    return b64


def apply_director_references(params, references, api_model='nai-diffusion-5-full'):
    """NovelAI Precise Reference (V5 / V4.5 모델별 공식 스펙 분기) 5종 병렬 배열을 params에 주입.
    - V5 (Effort High / Curated, 비인페인트): character&style / character&style_anyoutfit / character /
      character_mainoutfit / style / costume(의상), 강도 -5~5, secondary_strength=0 고정
    - V4.5 (인페인트 포함): character&style / character / style (의상은 공식 클라이언트와 동일하게 건너뜀),
      강도 0~1, 충실도(Fidelity) -> secondary_strength = 1 - fidelity
    - V4.0 / V3 / V5 Medium / V5 Inpainting: Precise Reference 미지원 -> 0 반환
    반환: 실제 주입된 레퍼런스 이미지 개수 (0이면 미적용)."""
    if not references or not isinstance(references, (list, tuple)):
        return 0
    mod = str(api_model or '').strip().lower()
    is_v5 = (
        mod.startswith('nai-diffusion-5')
        and not mod.endswith('-medium')
        and not mod.endswith('-inpainting')
    )
    is_v45 = mod.startswith('nai-diffusion-4-5')
    if not (is_v5 or is_v45):
        return 0
    max_refs = 16

    imgs = []
    descs = []
    info_ext = []
    strengths = []
    sec_strengths = []

    for ref in references:
        if len(imgs) >= max_refs:
            break
        if isinstance(ref, str):
            ref = {'path': ref, 'enabled': True}
        if not isinstance(ref, dict) or ref.get('enabled', True) is False:
            continue
        src = ref.get('path') or ref.get('dataUrl') or ref.get('b64') or ref.get('image')
        if not src:
            continue

        raw_mode = str(ref.get('mode') or 'character&style').strip().lower()
        keep_raw = ref.get('keepOutfit')
        if keep_raw is None:
            keep_raw = ref.get('preferSameOutfit')

        if raw_mode == 'character_mainoutfit':
            base_kind = 'character'
            keep_outfit = True if keep_raw is None else bool(keep_raw)
        elif raw_mode == 'character&style_anyoutfit':
            base_kind = 'character&style'
            keep_outfit = False if keep_raw is None else bool(keep_raw)
        elif raw_mode in ('outfit', 'costume'):
            base_kind = 'costume'
            keep_outfit = False
        elif raw_mode == 'character':
            base_kind = 'character'
            keep_outfit = bool(keep_raw) if keep_raw is not None else False
        elif raw_mode == 'style':
            base_kind = 'style'
            keep_outfit = False
        else:
            base_kind = 'character&style'
            keep_outfit = bool(keep_raw) if keep_raw is not None else True

        if is_v5:
            if base_kind == 'costume':
                wire_mode = 'costume'
            elif base_kind == 'style':
                wire_mode = 'style'
            elif base_kind == 'character':
                wire_mode = 'character_mainoutfit' if keep_outfit else 'character'
            else:
                wire_mode = 'character&style' if keep_outfit else 'character&style_anyoutfit'
        else:
            # V4.5는 의상(costume) 레퍼런스를 지원하지 않으므로 공식 클라이언트와 동일하게 건너뜀
            if base_kind == 'costume':
                continue
            wire_mode = base_kind

        try:
            b64 = prepare_reference_b64(src, is_v5=is_v5)
        except Exception:
            continue
        if not b64:
            continue

        try:
            st_val = float(ref.get('strength', 1.0) if ref.get('strength') is not None else 1.0)
        except Exception:
            st_val = 1.0

        if is_v5:
            st_val = round(float(np.clip(st_val, -5.0, 5.0)), 2)
            sec_val = 0.0
        else:
            st_val = round(float(np.clip(st_val, 0.0, 1.0)), 2)
            try:
                fid_val = float(ref.get('fidelity', 1.0) if ref.get('fidelity') is not None else 1.0)
            except Exception:
                fid_val = 1.0
            fid_val = float(np.clip(fid_val, 0.0, 1.0))
            # V4.5 UI 충실도(Fidelity 0~1) -> API secondary_strength (1 - Fidelity: 1.0일 때 0.0)
            sec_val = round(1.0 - fid_val, 2)

        imgs.append(b64)
        descs.append({
            'caption': {'base_caption': wire_mode, 'char_captions': []},
            'legacy_uc': False,
        })
        info_ext.append(1)
        strengths.append(st_val)
        sec_strengths.append(sec_val)

    if not imgs:
        return 0

    params['director_reference_images'] = imgs
    params['director_reference_descriptions'] = descs
    params['director_reference_information_extracted'] = info_ext
    params['director_reference_strength_values'] = strengths
    params['director_reference_secondary_strength_values'] = sec_strengths
    return len(imgs)


def build_multipart_nai_body(wire_payload):
    """V5 multipart/form-data 폴백 빌더 (director_reference_images 및 image/mask 바이너리 파트 분리)."""
    payload_copy = json.loads(json.dumps(wire_payload))
    params = payload_copy.setdefault('parameters', {})
    binary_parts = []  # [(field_name, filename, content_type, raw_bytes)]

    if isinstance(params.get('image'), str) and len(params['image']) > 64:
        img_bytes = base64.b64decode(params['image'])
        params['image'] = 'image'
        params['image_cache_secret_key'] = hashlib.sha256(img_bytes).hexdigest()
        binary_parts.append(('image', 'blob', 'image/png', img_bytes))

    if isinstance(params.get('mask'), str) and len(params['mask']) > 64:
        msk_bytes = base64.b64decode(params['mask'])
        params['mask'] = 'mask'
        params['mask_cache_secret_key'] = hashlib.sha256(msk_bytes).hexdigest()
        binary_parts.append(('mask', 'blob', 'image/png', msk_bytes))

    refs = params.get('director_reference_images')
    if isinstance(refs, list) and refs:
        ref_names = []
        ref_keys = []
        for idx, b64_str in enumerate(refs):
            part_name = f'director_reference_image_{idx}'
            r_bytes = base64.b64decode(b64_str)
            ref_names.append(part_name)
            ref_keys.append(hashlib.sha256(r_bytes).hexdigest())
            binary_parts.append((part_name, 'blob', 'image/png', r_bytes))
        params['director_reference_images'] = ref_names
        params['director_reference_image_cache_secret_keys'] = ref_keys
        params.pop('director_reference_images_cached', None)

    req_bytes = json.dumps(payload_copy).encode('utf-8')
    binary_parts.append(('request', 'blob', 'application/json', req_bytes))

    boundary = f'----DearestNaiBoundary{uuid.uuid4().hex}'
    buf = io.BytesIO()
    for field_name, filename, ctype, data in binary_parts:
        buf.write(f'--{boundary}\r\n'.encode('ascii'))
        buf.write(f'Content-Disposition: form-data; name="{field_name}"; filename="{filename}"\r\n'.encode('ascii'))
        buf.write(f'Content-Type: {ctype}\r\n\r\n'.encode('ascii'))
        buf.write(data)
        buf.write(b'\r\n')
    buf.write(f'--{boundary}--\r\n'.encode('ascii'))
    return f'multipart/form-data; boundary={boundary}', buf.getvalue()


def _build_mask_from_strokes(W, H, strokes):
    """strokes: [{x, y, r, erase?}] (좌표·반지름은 이미지 너비 W 기준 0..1 비율) -> uint8 (H, W) 0/255."""
    m = np.zeros((H, W), np.uint8)
    for st in (strokes or []):
        val = 0 if st.get('erase') else 255
        if 'pts' in st:
            pts = st['pts']
            r = max(2, int(round(float(st.get('r', 0.03)) * W)))
            for i, pt in enumerate(pts):
                px, py = int(round(float(pt[0]) * W)), int(round(float(pt[1]) * W))
                cv2.circle(m, (px, py), r, val, -1, cv2.LINE_AA)
                if i > 0:
                    p0 = pts[i - 1]
                    cv2.line(m, (int(round(float(p0[0]) * W)), int(round(float(p0[1]) * W))), (px, py), val, r * 2, cv2.LINE_AA)
        else:
            px, py = int(round(float(st.get('x', 0)) * W)), int(round(float(st.get('y', 0)) * W))
            r = max(2, int(round(float(st.get('r', 0.03)) * W)))
            cv2.circle(m, (px, py), r, val, -1, cv2.LINE_AA)
    return m


def _compute_crop_box(W, H, mask_u8, pad_mult=2.4):
    """마스크 주변 문맥을 넉넉히 포함한 크롭 박스 (x0, y0, x1, y1)."""
    ys, xs = np.nonzero(mask_u8 > 127)
    if len(xs) == 0:
        return 0, 0, W, H
    bx0, bx1 = int(xs.min()), int(xs.max())
    by0, by1 = int(ys.min()), int(ys.max())
    bw, bh = max(1, bx1 - bx0), max(1, by1 - by0)
    cx, cy = (bx0 + bx1) * 0.5, (by0 + by1) * 0.5
    side_w = max(512, int(round(bw * pad_mult)))
    side_h = max(512, int(round(bh * pad_mult)))
    # 정사각형에 가깝게 유지하되 원본 크기 이내로
    side = max(side_w, side_h)
    cw = min(W, side)
    ch = min(H, side)
    x0 = int(np.clip(round(cx - cw * 0.5), 0, max(0, W - cw)))
    y0 = int(np.clip(round(cy - ch * 0.5), 0, max(0, H - ch)))
    return x0, y0, min(W, x0 + cw), min(H, y0 + ch)


_RETRYABLE_HTTP = {429, 500, 502, 503, 504, 520, 521, 522, 523, 524}


def _clean_err_body(msg):
    s = (msg or '').strip()
    if not s:
        return ''
    low = s.lower()
    if low.startswith('<!doctype') or low.startswith('<html') or '<html' in low[:120]:
        return '일시적인 서버/클라우드플레어 응답 지연'
    return s[:220]


def _call_nai(payload, tok, return_meta=False, max_retries=3):
    has_refs = bool((payload.get('parameters') or {}).get('director_reference_images'))
    use_multipart = False
    raw = None
    last_err = None
    for attempt in range(max_retries + 1):
        if use_multipart:
            ctype, body = build_multipart_nai_body(payload)
        else:
            ctype = 'application/json'
            body = json.dumps(payload).encode('utf-8')
        req = urllib.request.Request(
            GEN_URL,
            data=body,
            method='POST',
            headers={
                'Authorization': f'Bearer {tok}',
                'Content-Type': ctype,
                'Accept': 'application/x-zip-compressed, application/octet-stream, */*',
                'User-Agent': 'Dearest-Retouch/2.0',
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=110) as r:
                raw = r.read()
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
                raise RuntimeError('NAI API 토큰이 올바르지 않아요 (401).')
            if e.code == 402:
                raise RuntimeError('NAI Anlas가 부족하거나 구독이 필요해요 (402).')
            clean = _clean_err_body(msg)
            if e.code == 429:
                last_err = RuntimeError('NAI 요청이 너무 빨라요. 잠시 후 다시 시도해 주세요 (429).')
            else:
                last_err = RuntimeError(f'NAI 서버 오류 ({e.code})' + (f': {clean}' if clean else ''))
            if e.code in _RETRYABLE_HTTP and attempt < max_retries:
                time.sleep(2.0 * (attempt + 1))
                continue
            raise last_err
        except Exception as e:
            last_err = RuntimeError(f'NAI 연결 실패: {e}')
            if attempt < max_retries:
                time.sleep(2.0 * (attempt + 1))
                continue
            raise last_err

    with zipfile.ZipFile(io.BytesIO(raw)) as zf:
        names = [n for n in zf.namelist() if n.lower().endswith(('.png', '.webp', '.jpg'))]
        if not names:
            raise RuntimeError('NAI 응답에 이미지가 없어요.')
        im_raw = Image.open(io.BytesIO(zf.read(names[0])))
        info = dict(im_raw.info or {})
        im_rgb = im_raw.convert('RGB')
        return (im_rgb, info) if return_meta else im_rgb


def run_generate(
    prompt,
    uc='',
    char_prompts=None,
    model_id='nai-diffusion-5-full',
    width=832,
    height=1216,
    scale=5.0,
    steps=28,
    seed=None,
    sampler='k_euler_ancestral',
    references=None,
):
    """원본 이미지 없이 베이스 프롬프트·캐릭터 프롬프트·모델로 완전히 새로 뽑기 (Text-to-Image).
    반환: dict(image=PIL RGB, seed=int, crop_box=(0,0,w,h), mode='txt2img', size=(w,h), model=api_model, meta=dict)"""
    tok = load_key()
    if not tok:
        raise RuntimeError('먼저 NAI API 토큰을 입력하고 저장해 주세요.')

    tw, th = _fit_opus_size(int(width or 832), int(height or 1216), max_pixels=1048576)
    m_info = MODEL_MAP.get(model_id) or MODELS[0]
    api_model = m_info['id']
    is_v4 = bool(m_info['v4'])

    prompt_s = (prompt or '').strip()
    if not prompt_s:
        prompt_s = 'best quality, amazing quality, very aesthetic, clean lineart'
    uc_s = (uc or '').strip() or DEFAULT_UC
    seed_i = int(seed) if (seed is not None and str(seed).strip() != '' and int(seed) >= 0) else random.randint(1, 2**31 - 1)
    steps_i = int(np.clip(int(steps), 10, 50))
    scale_f = float(np.clip(float(scale), 1.0, 12.0))

    params = dict(
        params_version=3 if is_v4 else 1,
        width=tw,
        height=th,
        scale=scale_f,
        sampler=sampler,
        steps=steps_i,
        n_samples=1,
        ucPreset=0,
        qualityToggle=True,
        seed=seed_i,
        extra_noise_seed=seed_i,
        negative_prompt=uc_s,
        cfg_rescale=0.0,
        noise_schedule='karras' if is_v4 else 'native',
        dynamic_thresholding=False,
        legacy=False,
        legacy_v3_extend=False,
    )

    if is_v4:
        char_pos_list = []
        char_neg_list = []
        has_custom_coords = False
        for cp in (char_prompts or []):
            if not isinstance(cp, dict):
                continue
            ptxt = str(cp.get('prompt') or '').strip()
            ntxt = str(cp.get('uc') or '').strip()
            if not ptxt and not ntxt:
                continue
            cx = float(cp.get('x', 0.5))
            cy = float(cp.get('y', 0.5))
            if abs(cx - 0.5) > 0.01 or abs(cy - 0.5) > 0.01:
                has_custom_coords = True
            rx = float(np.clip(cx, 0.0, 1.0))
            ry = float(np.clip(cy, 0.0, 1.0))
            centers = [dict(x=round(rx, 3), y=round(ry, 3))]
            char_pos_list.append(dict(char_caption=ptxt, centers=centers))
            char_neg_list.append(dict(char_caption=ntxt, centers=centers))

        params['v4_prompt'] = dict(
            caption=dict(base_caption=prompt_s, char_captions=char_pos_list),
            use_coords=has_custom_coords,
            use_order=True,
        )
        params['v4_negative_prompt'] = dict(
            caption=dict(base_caption=uc_s, char_captions=char_neg_list),
            legacy_uc=False,
        )
        params['deliberate_euler_ancestral_bug'] = False
        params['prefer_brownian'] = True
        params['skip_cfg_above_sigma'] = None
    elif char_prompts:
        extra = [str(c.get('prompt') or '').strip() for c in char_prompts if isinstance(c, dict) and str(c.get('prompt') or '').strip()]
        if extra:
            prompt_s = prompt_s + ', ' + ', '.join(extra)

    apply_director_references(params, references, api_model=api_model)

    payload = dict(
        input=prompt_s,
        model=api_model,
        action='generate',
        parameters=params,
    )
    gen_im, meta_info = _call_nai(payload, tok, return_meta=True)
    return dict(
        image=gen_im,
        seed=seed_i,
        crop_box=(0, 0, tw, th),
        mode='txt2img',
        size=(tw, th),
        model=api_model,
        meta=meta_info,
    )


def run_fix(
    image_path,
    prompt,
    uc='',
    char_prompts=None,
    strokes=None,
    mask_pil=None,
    model_id='nai-diffusion-4-5-full',
    strength=0.65,
    scale=5.0,
    steps=28,
    seed=None,
    crop_mode=True,
    sampler='k_euler_ancestral',
    feather=14,
    base_pil=None,
    references=None,
):
    """특정 부위 찐빠보정(인페인트) 또는 전체 i2i 실행.
    반환: dict(image=PIL RGB, seed=int, crop_box=(x0,y0,x1,y1), mode='infill'|'img2img', size=(w,h))"""
    tok = load_key()
    if not tok:
        raise RuntimeError('먼저 NAI API 토큰을 입력하고 저장해 주세요.')

    if base_pil is not None:
        im0 = base_pil.convert('RGB')
    else:
        im0 = ImageOps.exif_transpose(Image.open(image_path)).convert('RGB')
    W, H = im0.size

    if mask_pil is not None:
        mask_u8 = np.asarray(mask_pil.convert('L').resize((W, H), Image.NEAREST))
    else:
        mask_u8 = _build_mask_from_strokes(W, H, strokes)

    has_mask = bool((mask_u8 > 127).any())
    action = 'infill' if has_mask else 'img2img'

    if has_mask and crop_mode:
        x0, y0, x1, y1 = _compute_crop_box(W, H, mask_u8)
    else:
        x0, y0, x1, y1 = 0, 0, W, H

    cw, ch = x1 - x0, y1 - y0
    tw, th = _fit_opus_size(cw, ch, max_pixels=1048576)
    crop_im = im0.crop((x0, y0, x1, y1)).resize((tw, th), Image.LANCZOS)

    m_info = MODEL_MAP.get(model_id) or MODELS[0]
    api_model = m_info['inpaint'] if action == 'infill' else m_info['id']
    is_v4 = bool(m_info['v4'])

    prompt_s = (prompt or '').strip()
    if not prompt_s:
        prompt_s = 'best quality, amazing quality, very aesthetic, clean lineart'
    uc_s = (uc or '').strip() or DEFAULT_UC
    seed_i = int(seed) if (seed is not None and str(seed).strip() != '' and int(seed) >= 0) else random.randint(1, 2**31 - 1)
    strength_f = float(np.clip(float(strength), 0.01, 1.0))
    steps_i = int(np.clip(int(steps), 10, 50))
    scale_f = float(np.clip(float(scale), 1.0, 12.0))

    params = dict(
        params_version=3 if is_v4 else 1,
        width=tw,
        height=th,
        scale=scale_f,
        sampler=sampler,
        steps=steps_i,
        n_samples=1,
        ucPreset=0,
        qualityToggle=True,
        seed=seed_i,
        extra_noise_seed=seed_i,
        image=_b64_png(crop_im),
        strength=strength_f,
        noise=0.0,
        add_original_image=True,
        negative_prompt=uc_s,
        cfg_rescale=0.0,
        noise_schedule='karras' if is_v4 else 'native',
        dynamic_thresholding=False,
        legacy=False,
        legacy_v3_extend=False,
    )

    if is_v4:
        char_pos_list = []
        char_neg_list = []
        has_custom_coords = False
        for cp in (char_prompts or []):
            if not isinstance(cp, dict):
                continue
            ptxt = str(cp.get('prompt') or '').strip()
            ntxt = str(cp.get('uc') or '').strip()
            if not ptxt and not ntxt:
                continue
            cx = float(cp.get('x', 0.5))
            cy = float(cp.get('y', 0.5))
            if abs(cx - 0.5) > 0.01 or abs(cy - 0.5) > 0.01:
                has_custom_coords = True
            # 크롭 모드일 때 원본 좌표를 크롭 박스 내부 좌표(0.05..0.95)로 재매핑
            if has_mask and crop_mode and cw > 0 and ch > 0:
                rx = float(np.clip((cx * W - x0) / cw, 0.05, 0.95))
                ry = float(np.clip((cy * H - y0) / ch, 0.05, 0.95))
            else:
                rx, ry = float(np.clip(cx, 0.0, 1.0)), float(np.clip(cy, 0.0, 1.0))
            centers = [dict(x=round(rx, 3), y=round(ry, 3))]
            char_pos_list.append(dict(char_caption=ptxt, centers=centers))
            char_neg_list.append(dict(char_caption=ntxt, centers=centers))

        params['v4_prompt'] = dict(
            caption=dict(base_caption=prompt_s, char_captions=char_pos_list),
            use_coords=has_custom_coords and not (has_mask and crop_mode),
            use_order=True,
        )
        params['v4_negative_prompt'] = dict(
            caption=dict(base_caption=uc_s, char_captions=char_neg_list),
            legacy_uc=False,
        )
        params['deliberate_euler_ancestral_bug'] = False
        params['prefer_brownian'] = True
        params['skip_cfg_above_sigma'] = None
    elif char_prompts:
        extra = [str(c.get('prompt') or '').strip() for c in char_prompts if isinstance(c, dict) and str(c.get('prompt') or '').strip()]
        if extra:
            prompt_s = prompt_s + ', ' + ', '.join(extra)

    if action == 'infill':
        crop_m = mask_u8[y0:y1, x0:x1]
        # 마스크는 8x8 잠재 격자에 맞춰 RGB로 보내고 페더링 경계보다 넉넉히 확장
        fe_m = max(3, int(round(feather * max(cw, ch) / 800.0)))
        k_dil = max(9, (fe_m + 8) | 1)
        crop_m_dil = cv2.dilate((crop_m > 127).astype(np.uint8) * 255, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k_dil, k_dil)))
        m_small = Image.fromarray(crop_m_dil).resize((max(1, tw // 8), max(1, th // 8)), Image.BILINEAR).point(lambda v: 255 if v > 0 else 0)
        m_pil = m_small.resize((tw, th), Image.NEAREST).convert('RGB')
        params['mask'] = _b64_png(m_pil)
        params['inpaintImg2ImgStrength'] = strength_f
        params['color_correct'] = True
        if strength_f < 0.999:
            # NAI V4/V4.5/V5 infill은 params['img2img'] 객체를 같이 넘겨야 강도(<1.0)가 실제로 먹음
            params['img2img'] = dict(strength=strength_f, color_correct=True)

    apply_director_references(params, references, api_model=api_model)

    payload = dict(
        input=prompt_s,
        model=api_model,
        action=action,
        parameters=params,
    )

    gen_im, meta_info = _call_nai(payload, tok, return_meta=True)
    gen_crop = gen_im.resize((cw, ch), Image.LANCZOS)

    # 결과 합성: 인페인트는 칠한 마스크(부드러운 페더링) 안쪽만 원본에 합쳐서 주변 훼손 0%!
    if action == 'infill':
        orig_arr = np.asarray(im0, np.float32)
        gen_arr = np.asarray(gen_crop, np.float32)
        crop_m = (mask_u8[y0:y1, x0:x1] > 127).astype(np.float32)
        fe = max(3, int(round(feather * max(cw, ch) / 800.0)))
        # 마스크 안쪽은 1.0 유지, 바깥 경계로 부드럽게 블렌딩
        k_d = max(3, (fe // 2) | 1)
        m_dil = cv2.dilate(crop_m, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k_d, k_d)))
        alpha = cv2.GaussianBlur(m_dil, (0, 0), max(1.5, fe * 0.45))
        alpha = np.clip(np.maximum(crop_m, alpha), 0.0, 1.0)[..., None]
        out_arr = orig_arr.copy()
        out_arr[y0:y1, x0:x1] = orig_arr[y0:y1, x0:x1] * (1.0 - alpha) + gen_arr * alpha
        final_im = Image.fromarray(np.clip(out_arr + 0.5, 0, 255).astype(np.uint8))
    else:
        final_im = gen_crop

    return dict(
        image=final_im,
        seed=seed_i,
        crop_box=(x0, y0, x1, y1),
        mode=action,
        size=(tw, th),
        model=api_model,
        meta=meta_info,
    )


def run_remove(image_path, strokes, feather=8, base_pil=None):
    """포토샵 제거 도구 방식: 칠한 영역을 프롬프트 없이 로컬 AI(LaMa)로 깔끔히 제거.
    반환: run_fix와 동일한 형식의 dict."""
    import head
    if not head.available():
        raise RuntimeError('로컬 AI 제거 모델(lama.onnx)을 찾을 수 없어요.')
    if base_pil is not None:
        im0 = base_pil.convert('RGB')
    else:
        im0 = ImageOps.exif_transpose(Image.open(image_path)).convert('RGB')
    W, H = im0.size
    mask_u8 = _build_mask_from_strokes(W, H, strokes)
    if not (mask_u8 > 127).any():
        raise RuntimeError('먼저 지울 영역을 브러쉬로 칠해 주세요.')

    x0, y0, x1, y1 = _compute_crop_box(W, H, mask_u8, pad_mult=3.0)
    cw, ch = x1 - x0, y1 - y0
    orig_f = np.asarray(im0, np.float32) / 255.0
    crop_rgb = orig_f[y0:y1, x0:x1]
    crop_m = mask_u8[y0:y1, x0:x1] > 127

    # 경계 잔선 방지용 약한 팽창 후 로컬 LaMa 인페인팅
    k_dil = max(3, int(round(min(cw, ch) * 0.008)) | 1)
    hole = cv2.dilate(crop_m.astype(np.uint8), cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k_dil, k_dil))) > 0
    filled = head.inpaint(crop_rgb, hole)

    fe = max(2, int(round(feather * max(cw, ch) / 900.0)))
    k_d = max(3, (fe // 2) | 1)
    m_f = crop_m.astype(np.float32)
    m_dil = cv2.dilate(m_f, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k_d, k_d)))
    alpha = cv2.GaussianBlur(m_dil, (0, 0), max(1.2, fe * 0.45))
    alpha = np.clip(np.maximum(m_f, alpha), 0.0, 1.0)[..., None]

    out_f = orig_f.copy()
    out_f[y0:y1, x0:x1] = crop_rgb * (1.0 - alpha) + filled * alpha
    final_im = Image.fromarray((np.clip(out_f, 0.0, 1.0) * 255.0 + 0.5).astype(np.uint8))
    return dict(
        image=final_im,
        seed=0,
        crop_box=(x0, y0, x1, y1),
        mode='remove',
        size=(cw, ch),
        model='local-lama',
    )


def _build_pnginfo(meta):
    from PIL import PngImagePlugin
    if not meta:
        return None
    pi = PngImagePlugin.PngInfo()
    added = False
    for k, v in (meta or {}).items():
        if isinstance(v, str) and k not in ('dpi', 'gamma', 'srgb'):
            try:
                pi.add_text(k, v)
                added = True
            except Exception:
                pass
    return pi if added else None


def save_fixed(orig_path, fixed_im, meta=None):
    """원본을 같은 폴더 '이전\\찐빠보정'에 안전 보관 후 수정본 덮어쓰기 (PNG/WebP/JPG 메타데이터 보존)."""
    d, name = os.path.split(orig_path)
    bk_dir = os.path.join(d, '이전', '찐빠보정')
    os.makedirs(bk_dir, exist_ok=True)
    stem, ext = os.path.splitext(name)
    ts = time.strftime('%Y%m%d_%H%M%S')
    bk_path = os.path.join(bk_dir, f'{stem}_{ts}{ext}')
    if not os.path.exists(bk_path):
        shutil.copy2(orig_path, bk_path)

    orig_exif = None
    try:
        with Image.open(orig_path) as raw_im:
            orig_info = dict(raw_im.info or {})
            orig_exif = orig_info.get('exif')
            if meta is None:
                meta = orig_info
    except Exception:
        pass

    tmp = orig_path + '.naifix.tmp'
    low = ext.lower()
    if low == '.webp':
        kw = dict(quality=95, method=4)
        if orig_exif:
            kw['exif'] = orig_exif
        fixed_im.save(tmp, 'WEBP', **kw)
    elif low in ('.jpg', '.jpeg'):
        kw = dict(quality=95, subsampling=0)
        if orig_exif:
            kw['exif'] = orig_exif
        fixed_im.convert('RGB').save(tmp, 'JPEG', **kw)
    else:
        kw = dict(compress_level=4)
        pi = _build_pnginfo(meta)
        if pi is not None:
            kw['pnginfo'] = pi
        fixed_im.save(tmp, 'PNG', **kw)
    os.replace(tmp, orig_path)
    return bk_path


_STYLE_DROP_TOKENS = (
    'artist:', 'masterpiece', 'best quality', 'amazing quality', 'very aesthetic', 'aesthetic',
    'highres', 'absurdres', 'incredibly absurdres', 'newest', 'recent', 'year 202', 'year 201', 'no text',
    'artist collaboration', 'thick lineart', 'black lineart', 'anime coloring', 'cel shading',
    'high contrast', 'ink (medium)', 'vivid colors', 'cool colored', 'warm colored',
    'muted color', 'pastel colors', 'cinematic lighting', 'rim lighting', 'neutral lighting',
    'flat color', 'watercolor', 'oil painting', 'sketch', 'monochrome',
    '4k', 'realistic', 'semi-realistic', 'highly detailed', 'eye reflection', 'depth of field', 'scenery',
)


def _norm_tag_key(tok):
    import re
    s = str(tok or '').strip().lower()
    s = re.sub(r'^-?\d+(?:\.\d+)?::', '', s)
    s = s.replace('::', '').strip('{}[]() ')
    return re.sub(r'\s+', ' ', s)


def _split_nai_chunks(text):
    """NAI 가중치 블록(1.5::a, b::)을 찢지 않고 최상위 쉼표/줄바꿈 단위로 분리."""
    chunks, buf = [], []
    in_w = False
    i, n = 0, len(text)
    while i < n:
        if text[i:i + 2] == '::':
            buf.append('::')
            in_w = not in_w
            i += 2
            continue
        ch = text[i]
        if not in_w and ch in (',', '\n'):
            part = ''.join(buf).strip()
            if part:
                chunks.append(part)
            buf = []
            i += 1
            continue
        buf.append(ch)
        i += 1
    part = ''.join(buf).strip()
    if part:
        chunks.append(part)
    return chunks


def extract_scene_tags(orig_prompt, preset_prompt=''):
    """원본 베이스 프롬프트에서 작가·화풍·품질 태그를 걷어내고 장면·배경·구도·표정 태그만 추출."""
    if not orig_prompt:
        return ''
    existing = {_norm_tag_key(t) for t in str(preset_prompt or '').replace('\n', ',').split(',') if t.strip()}
    kept = []
    seen = set(existing)
    for chunk in _split_nai_chunks(str(orig_prompt)):
        tok = chunk.strip().strip(',')
        if not tok:
            continue
        # 가중치 블록 안의 하위 태그가 전부 화풍/작가/품질이면 블록 전체를 제외
        inner_parts = [p.strip() for p in tok.replace('\n', ',').split(',') if _norm_tag_key(p)]
        if not inner_parts:
            continue
        if all(any(w in _norm_tag_key(p) for w in _STYLE_DROP_TOKENS) for p in inner_parts):
            continue
        k = _norm_tag_key(tok)
        if not k or k in seen:
            continue
        seen.add(k)
        kept.append(tok)
    return ', '.join(kept)


def build_macro_prompts(orig_meta, preset_prompt, preset_uc, cur_chars, tag_mode='preset_plus_char'):
    """일괄 재생성 시 장별 (prompt, uc, char_prompts) 조합.
    tag_mode:
      - 'preset_plus_char': 프리셋 베이스/UC + 각 그림 원본 캐릭터 태그 (없으면 화면 캐릭터 폴백)
      - 'preset_plus_scene': 프리셋 베이스/UC + 원본 장면 태그(작가/화풍 제외) + 원본 캐릭터 태그
      - 'orig_all': 각 그림 원본 베이스/UC/캐릭터 태그 전부 유지 (모델만 교체)
      - 'current_all': 프리셋/현재 입력칸 그대로 모든 장에 적용"""
    meta = orig_meta or {}
    p_base = (preset_prompt or '').strip()
    u_base = (preset_uc or '').strip()
    m_p = (meta.get('prompt') or '').strip()
    m_u = (meta.get('uc') or '').strip()
    m_chars = meta.get('chars') or []
    eff_chars = m_chars if m_chars else (cur_chars or [])

    if tag_mode == 'orig_all':
        return (m_p or p_base), (m_u or u_base), eff_chars
    if tag_mode == 'current_all':
        return p_base, u_base, (cur_chars or [])
    if tag_mode == 'preset_plus_scene':
        scene = extract_scene_tags(m_p, p_base)
        merged = f'{p_base}, {scene}' if (p_base and scene) else (p_base or scene)
        return merged, u_base, eff_chars
    # default: 'preset_plus_char'
    return p_base, u_base, eff_chars


def strip_copy_suffix(stem):
    """파일명 끝의 (1), [2] 등 번호를 제거해 셀렉 묶음 이름과 일치시킴."""
    import re
    s = str(stem or '').strip()
    s = re.sub(r'(?:\s*(?:\(\d+\)|\[\d+\]))+$', '', s).strip()
    return s or 'NAI'


def save_numbered_image(im, out_dir, stem, meta=None):
    """셀렉 '같은 이름끼리' 묶음 호환 파일명: '<stem> (1).png', '(2).png'... 로 안전 저장."""
    os.makedirs(out_dir, exist_ok=True)
    base = strip_copy_suffix(stem)
    n = 1
    while True:
        cand = os.path.join(out_dir, f'{base} ({n}).png')
        if not os.path.exists(cand):
            break
        n += 1
    tmp = cand + '.tmp'
    kw = dict(compress_level=4)
    pi = _build_pnginfo(meta)
    if pi is not None:
        kw['pnginfo'] = pi
    im.save(tmp, 'PNG', **kw)
    os.replace(tmp, cand)
    return cand


def _autosaver_model(model_id):
    s = str(model_id or '').strip().lower()
    if '5-curated' in s:
        return '5-curated'
    if '5' in s and '4-5' not in s and '4.5' not in s:
        return '5'
    if '4-5-curated' in s or '4.5-curated' in s:
        return '4.5-curated'
    if '4-5' in s or '4.5' in s:
        return '4.5'
    return ''


def _autosaver_resolution(gen_size, image_path=None):
    gs = str(gen_size or 'same').strip().lower()
    if gs in ('portrait', 'landscape', 'square'):
        return gs
    w, h = 0, 0
    if 'x' in gs:
        try:
            pw, ph = gs.split('x', 1)
            w, h = int(pw), int(ph)
        except Exception:
            w, h = 0, 0
    elif image_path and os.path.isfile(image_path):
        try:
            with Image.open(image_path) as im:
                w, h = ImageOps.exif_transpose(im).size
        except Exception:
            w, h = 0, 0
    if w > 0 and h > 0:
        if w > h * 1.08:
            return 'landscape'
        if h > w * 1.08:
            return 'portrait'
        return 'square'
    return 'landscape'


def _parse_axes_from_title(title, image_path=''):
    """'재스퍼_교내 경계' -> (folderName='재스퍼', axes={char, bg, emo})"""
    import re
    clean = strip_copy_suffix(title)
    char, bg, emo = '', '', ''
    if '_' in clean:
        char, rest = clean.split('_', 1)
        char, rest = char.strip(), rest.strip()
        if ' ' in rest:
            bg, emo = rest.rsplit(' ', 1)
            bg, emo = bg.strip(), emo.strip()
        else:
            emo = rest
    else:
        parts = clean.split()
        if len(parts) >= 2:
            char, emo = parts[0], ' '.join(parts[1:])
        else:
            char = clean
    if not char and image_path:
        char = os.path.basename(os.path.dirname(image_path))
    folder = re.sub(r'[\\/:*?"<>|]+', '_', char).strip(' .')[:60]
    axes = {'char': char[:80], 'bg': bg[:80], 'emo': emo[:80]} if (char or bg or emo) else None
    return folder, axes


def build_autosaver_queue(
    paths,
    preset_prompt='',
    preset_uc='',
    cur_chars=None,
    tag_mode='preset_plus_char',
    model_id='nai-diffusion-5-full',
    per_count=1,
    steps=28,
    guidance=5.0,
    gen_size='same',
):
    """체크/선택한 이미지 목록으로 NAI 오토세이버(queueSchemaVersion=3) 대기열 JSON 생성."""
    import uuid
    from datetime import datetime, timezone

    items = []
    skipped = []
    from_backup = 0
    as_model = _autosaver_model(model_id)
    count_i = max(1, min(9999, int(per_count or 1)))
    steps_i = max(1, min(50, int(steps or 28)))
    guid_f = round(max(0.0, min(10.0, float(guidance if guidance is not None else 5.0))), 1)

    for p in (paths or []):
        if not p or not os.path.isfile(p):
            continue
        stem = os.path.splitext(os.path.basename(p))[0]
        title = strip_copy_suffix(stem)
        orig_meta = extract_meta(p) if tag_mode != 'current_all' else {}
        if orig_meta.get('from_backup'):
            from_backup += 1
        p_use, u_use, chars_use = build_macro_prompts(orig_meta, preset_prompt, preset_uc, cur_chars or [], tag_mode)
        if tag_mode != 'current_all' and not chars_use and not orig_meta.get('prompt'):
            skipped.append(os.path.basename(p))
            continue

        char_pos = ' ;; '.join(str(c.get('prompt') or '').strip() for c in (chars_use or []) if isinstance(c, dict) and str(c.get('prompt') or '').strip())
        char_neg = ' ;; '.join(str(c.get('uc') or '').strip() for c in (chars_use or []) if isinstance(c, dict) and str(c.get('uc') or '').strip())
        folder, axes = _parse_axes_from_title(title, p)
        res_key = _autosaver_resolution(gen_size, p)

        item = {
            'id': f'q_{uuid.uuid4().hex[:8]}_{uuid.uuid4().hex[:6]}',
            'title': title[:80],
            'basePrompt': p_use,
            'baseNegativePrompt': u_use,
            'characterPrompt': char_pos,
            'negativePrompt': char_neg,
            'count': count_i,
            'steps': steps_i,
            'guidance': guid_f,
            'resolution': res_key,
        }
        if as_model:
            item['model'] = as_model
            if as_model.startswith('5'):
                item['effort'] = 'high'
        if folder:
            item['folderName'] = folder
        if axes:
            item['axes'] = axes
        items.append(item)

    envelope = {
        'app': 'NAI-Auto-Saver',
        'queueSchemaVersion': 3,
        'exportedAt': datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.000Z'),
        'queue': {
            'schemaVersion': 3,
            'items': items,
        },
    }
    return envelope, dict(total=len(items), from_backup=from_backup, skipped=skipped)


def save_new_image(im, out_dir, stem='NAI', meta=None):
    """새로 뽑은 이미지를 겹치지 않는 PNG 파일로 저장하고 경로를 반환."""
    os.makedirs(out_dir, exist_ok=True)
    base = (stem or 'NAI').strip() or 'NAI'
    ts = time.strftime('%Y%m%d_%H%M%S')
    cand = os.path.join(out_dir, f'{base}_{ts}.png')
    n = 1
    while os.path.exists(cand):
        cand = os.path.join(out_dir, f'{base}_{ts}_{n}.png')
        n += 1
    tmp = cand + '.tmp'
    kw = dict(compress_level=4)
    pi = _build_pnginfo(meta)
    if pi is not None:
        kw['pnginfo'] = pi
    im.save(tmp, 'PNG', **kw)
    os.replace(tmp, cand)
    return cand


_PERSON_TAG_WORDS = (
    '1boy', '1girl', '2boys', '2girls', 'multiple boys', 'multiple girls', 'solo', 'couple',
    'male focus', 'female focus', 'boy', 'girl', 'man', 'woman', 'person', 'character',
    'hair', 'bangs', 'ponytail', 'braid', 'ahoge', 'sidelocks', 'eyes', 'eye', 'pupils',
    'eyebrows', 'eyelashes', 'face', 'nose', 'mouth', 'lips', 'smile', 'frown', 'blush',
    'blushing', 'expression', 'looking at', 'looking away', 'looking back', 'gaze',
    'ear', 'ears', 'neck', 'collarbone', 'shoulder', 'shoulders', 'arm', 'arms', 'hand',
    'hands', 'finger', 'fingers', 'chest', 'torso', 'waist', 'hip', 'leg', 'legs', 'body',
    'portrait', 'upper body', 'cowboy shot', 'full body', 'close-up', 'from side', 'from behind',
    'shirt', 'suit', 'jacket', 'coat', 'dress', 'uniform', 'hoodie', 'sweater', 'vest',
    'tie', 'necktie', 'ribbon', 'collar', 'sleeve', 'sleeves', 'pants', 'skirt', 'gloves',
    'glasses', 'eyewear', 'earring', 'necklace', 'jewelry', 'hat', 'cap', 'headwear',
    'standing', 'sitting', 'leaning', 'holding', 'crossed arms', 'hands in pockets', 'pose',
    'sweat', 'tears', 'scar', 'mole', 'freckles', 'tattoo', 'skin', 'jaw', 'chin',
)


def _bg_prompt_from_meta(meta):
    """원본 NAI 메타데이터에서 인물 태그를 걷어내고 화풍·배경·조명 태그만 남김."""
    base = (meta or {}).get('prompt') or ''
    kept = []
    for raw_tok in base.split(','):
        tok = raw_tok.strip()
        if not tok:
            continue
        low = tok.lower().strip('{}[]() ')
        if any(w in low for w in _PERSON_TAG_WORDS):
            continue
        kept.append(tok)
    prefix = 'no humans, empty background, scenery, clean seamless background'
    if kept:
        return prefix + ', ' + ', '.join(kept[:35])
    return prefix + ', best quality, amazing quality, very aesthetic, detailed background'


def inpaint_background(
    rgb_f32,
    hole_bool,
    alpha=None,
    image_path=None,
    model_id='nai-diffusion-5-full',
    strength=1.0,
    scale=5.0,
    steps=28,
    feather=8,
):
    """캐릭터 변형 후 비어버린 배경 영역(hole_bool)만 NAI API 인페인팅으로 자연스럽게 복원.
    - strength=1.0 + 8x8 격자 정렬 RGB 마스크로 순수 노이즈에서 배경만 자연스럽게 생성 (회색 프리필/계단 테두리 방지)
    - 크롭 영역은 Opus 무료 한도(1024×1024) 이내로 자동 조정
    반환: rgb float32 (H, W, 3) 0..1"""
    tok = load_key()
    if not tok:
        raise RuntimeError('NAI 배경 메우기를 쓰려면 먼저 NAI API 토큰을 입력·저장해 주세요.')

    h, w = rgb_f32.shape[:2]
    hole = np.asarray(hole_bool, dtype=bool)
    if not hole.any():
        return rgb_f32

    # _pushpull 회색 프리필을 쓰면 NAI가 회색 박스를 원본 구조로 오인해 회색 계단 테두리를 그림 → 원본을 그대로 보내고 strength=1.0으로 채움
    im0 = Image.fromarray((np.clip(rgb_f32, 0, 1) * 255 + 0.5).astype(np.uint8))

    mask_u8 = hole.astype(np.uint8) * 255
    x0, y0, x1, y1 = _compute_crop_box(w, h, mask_u8, pad_mult=2.8)
    cw, ch = x1 - x0, y1 - y0
    tw, th = _fit_opus_size(cw, ch, max_pixels=1048576)
    crop_im = im0.crop((x0, y0, x1, y1)).resize((tw, th), Image.LANCZOS)

    m_info = MODEL_MAP.get(model_id) or MODELS[0]
    api_model = m_info['inpaint']
    is_v4 = bool(m_info['v4'])

    meta = extract_meta(image_path) if (image_path and os.path.isfile(image_path)) else {}
    prompt_s = _bg_prompt_from_meta(meta)
    uc_base = (meta.get('uc') or '').strip() or DEFAULT_UC
    uc_s = (
        '1boy, 1girl, 2boys, 2girls, person, human, character, hair, head, face, ear, neck, '
        'shoulder, arm, hand, clothes, silhouette, ghosting, shadow of person, blurry background, '
        + uc_base
    )
    seed_i = random.randint(1, 2**31 - 1)
    strength_f = float(np.clip(float(strength), 0.5, 1.0))
    steps_i = int(np.clip(int(steps), 15, 50))
    scale_f = float(np.clip(float(scale), 1.0, 10.0))

    crop_m = mask_u8[y0:y1, x0:x1]
    # NAI는 마스크를 8x8 잠재 격자 단위로 처리하므로, 8x8 격자에 맞춘 RGB 마스크를 실제 합성 범위(bl)보다 넉넉히 확장해 전송
    fe = max(2, int(round(feather * max(cw, ch) / 900.0)))
    k_dil = max(17, (fe * 2 + 16) | 1)
    crop_m_dil = cv2.dilate((crop_m > 127).astype(np.uint8) * 255, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k_dil, k_dil)))
    m_small = Image.fromarray(crop_m_dil).resize((max(1, tw // 8), max(1, th // 8)), Image.BILINEAR).point(lambda v: 255 if v > 0 else 0)
    m_pil = m_small.resize((tw, th), Image.NEAREST).convert('RGB')

    params = dict(
        params_version=3 if is_v4 else 1,
        width=tw,
        height=th,
        scale=scale_f,
        sampler='k_euler_ancestral',
        steps=steps_i,
        n_samples=1,
        ucPreset=0,
        qualityToggle=True,
        seed=seed_i,
        extra_noise_seed=seed_i,
        image=_b64_png(crop_im),
        mask=_b64_png(m_pil),
        strength=strength_f,
        inpaintImg2ImgStrength=strength_f,
        noise=0.0,
        add_original_image=True,
        negative_prompt=uc_s,
        cfg_rescale=0.0,
        noise_schedule='karras' if is_v4 else 'native',
        dynamic_thresholding=False,
        legacy=False,
        legacy_v3_extend=False,
    )
    if is_v4:
        params['v4_prompt'] = dict(
            caption=dict(base_caption=prompt_s, char_captions=[]),
            use_coords=False,
            use_order=True,
        )
        params['v4_negative_prompt'] = dict(
            caption=dict(base_caption=uc_s, char_captions=[]),
            legacy_uc=False,
        )
        params['deliberate_euler_ancestral_bug'] = False
        params['prefer_brownian'] = True
        params['skip_cfg_above_sigma'] = None

    payload = dict(input=prompt_s, model=api_model, action='infill', parameters=params)
    gen_im = _call_nai(payload, tok)
    gen_crop = np.asarray(gen_im.resize((cw, ch), Image.LANCZOS), np.float32) / 255.0

    # 빈자리(+ 좁은 페더링 경계)만 NAI 결과로 치환 — 바깥 원본 배경은 100% 보존
    cm_f = (crop_m > 127).astype(np.float32)
    k_d = max(3, (fe // 2) | 1)
    m_d = cv2.dilate(cm_f, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k_d, k_d)))
    bl = cv2.GaussianBlur(m_d, (0, 0), max(1.2, fe * 0.4))
    bl = np.clip(np.maximum(cm_f, bl), 0.0, 1.0)[..., None]

    out = rgb_f32.astype(np.float32).copy()
    out[y0:y1, x0:x1] = out[y0:y1, x0:x1] * (1.0 - bl) + gen_crop * bl
    return np.clip(out, 0.0, 1.0)
