"""얼굴 세부 조정 (한장 편집 > 체형·얼굴 > 얼굴 만지기).
포토샵 '얼굴 인식 유동화'·심즈4 얼굴 만들기처럼, 부위(눈·눈썹·코·입·턱·볼)마다 동그란 영역을 두고
그 영역만 옮기기 · 크게/작게 · 가로/세로 · 기울이기를 해요. 영역 둘레는 부드럽게 원래대로 이어져요.

- 영역(zone): c=[x, y](가운데), rx, ry(반지름), ang(기울기, 라디안). 좌표·길이는 모두 '그림 가로 길이로 나눈 비율'.
- 변형(t): dx, dy(영역의 가로·세로 축 방향으로 옮김, 비율) · s(전체 크기) · w(가로) · h(세로) · rot(도)
- 얼굴 인식이 빗나간 그림은 사용자가 영역 자리를 직접 맞춰요(zones 로 넘어옴).
  인식도 못 했고 자리도 안 맞춘 부위는 건드리지 않아요."""
import math
import numpy as np
import cv2

# kind: 'rigid' = 안쪽은 통째로 움직이고 둘레에서 풀림(눈·눈썹·코·입) / 'soft' = 붓으로 민 것처럼 가운데가 가장 많이(턱·볼)
PARTS = [
    ('eye_l', '눈', 'rigid', 'eye_r'), ('eye_r', '눈', 'rigid', 'eye_l'),
    ('brow_l', '눈썹', 'rigid', 'brow_r'), ('brow_r', '눈썹', 'rigid', 'brow_l'),
    ('nose', '코', 'rigid', None), ('mouth', '입', 'rigid', None),
    ('forehead', '이마', 'soft', None),
    ('chin', '턱 끝', 'soft', None),
    ('jaw_l', '턱선', 'soft', 'jaw_r'), ('jaw_r', '턱선', 'soft', 'jaw_l'),
    ('cheek_l', '볼', 'soft', 'cheek_r'), ('cheek_r', '볼', 'soft', 'cheek_l'),
]
# 세부 점(sub): 눈·입 안의 작은 점. 부모 영역(눈·입) 안에서의 자리(가로·세로 반지름 대비)와 범위로 정해져서
# 부모 자리를 맞추면 같이 따라가요. 그림 왼쪽 눈(eye_l)은 코 쪽이 오른쪽(+)이에요.
#   이름: (부모, 가로 자리, 세로 자리, 범위(부모 가로 반지름 대비), 짝)
SUBS = {
    'eye_l_in': ('eye_l', 0.66, 0.06, 0.42, 'eye_r_in'), 'eye_r_in': ('eye_r', -0.66, 0.06, 0.42, 'eye_l_in'),
    'eye_l_out': ('eye_l', -0.66, 0.0, 0.42, 'eye_r_out'), 'eye_r_out': ('eye_r', 0.66, 0.0, 0.42, 'eye_l_out'),
    'eye_l_up': ('eye_l', 0.0, -0.42, 0.4, 'eye_r_up'), 'eye_r_up': ('eye_r', 0.0, -0.42, 0.4, 'eye_l_up'),
    'eye_l_lo': ('eye_l', 0.0, 0.4, 0.4, 'eye_r_lo'), 'eye_r_lo': ('eye_r', 0.0, 0.4, 0.4, 'eye_l_lo'),
    'mouth_cl': ('mouth', -0.76, 0.0, 0.36, 'mouth_cr'), 'mouth_cr': ('mouth', 0.76, 0.0, 0.36, 'mouth_cl'),
    'lip_up': ('mouth', 0.0, -0.36, 0.38, None), 'lip_lo': ('mouth', 0.0, 0.4, 0.38, None),
}
# 눈꺼풀·입술 가운데 점은 가로로 넓게 퍼지게 (한 점만 볼록 튀어나오지 않고 선 전체가 활처럼 움직이도록)
SUB_WIDE = {'eye_l_up': 2.0, 'eye_r_up': 2.0, 'eye_l_lo': 2.0, 'eye_r_lo': 2.0, 'lip_up': 1.9, 'lip_lo': 1.9,
            'forehead': 1.9}     # 이마 좌우: 헤어라인 전체가 활처럼 움직이게
PARTS += [(n, '세부', 'sub', v[4]) for n, v in SUBS.items()]
# 눈동자(iris): 눈 안에서 눈동자만 따로 옮김(시선). 변형이 아니라 오려서 옮기는 방식이라 gaze.py 가 처리해요.
PUPILS = {'pupil_l': 'eye_l', 'pupil_r': 'eye_r'}
PARTS += [('pupil_l', '눈동자', 'iris', 'pupil_r'), ('pupil_r', '눈동자', 'iris', 'pupil_l')]
IRIS_MOVE = 1.2                  # 눈동자 옮기기 한계 = 눈동자 반지름의 1.2배
KIND = {p[0]: p[2] for p in PARTS}
PINCH = {'chin', 'forehead'}     # 가로로 좁히기·넓히기(w)를 쓰는 부드러운 부위
# 좁히기·넓히기 붓: (중심을 세로로 옮기는 양, 가로 범위, 세로 범위) — 모두 영역 반지름 대비
#   턱 끝: 중심을 턱 끝 쪽으로 조금 내리고 위로는 짧게(입이 덜 좁아지게) / 이마: 관자놀이까지 넓게, 눈썹 쪽으로는 짧게
#   이마(2.7.11): 동그라미 = 이마 그 자체(위 끝 = 헤어라인, 아래 끝 = 눈썹 바로 위). 그래서 중심을 헤어라인 쪽으로 올려 잡음
PINCH_SHAPE = {'chin': (0.3, 2.1, 1.25), 'forehead': (-0.9, 4.2, 1.9)}


def sub_zone(name, parent):
    """부모 영역에서 세부 점의 자리·범위를 계산."""
    _p, fu, fv, fr, _pair = SUBS[name]
    ang = float(parent.get('ang', 0.0) or 0.0)
    e1 = (math.cos(ang), math.sin(ang))
    e2 = (-e1[1], e1[0])
    rx, ry = float(parent['rx']), float(parent['ry'])
    c = [parent['c'][0] + fu * rx * e1[0] + fv * ry * e2[0], parent['c'][1] + fu * rx * e1[1] + fv * ry * e2[1]]
    r = max(0.004, fr * rx)
    z = dict(c=[float(c[0]), float(c[1])], rx=float(r), ry=float(r), ang=ang)
    if parent.get('guess') and not parent.get('user'):
        z['guess'] = True
    return z

_EYE_L = [33, 7, 163, 144, 145, 153, 154, 155, 133, 173, 157, 158, 159, 160, 161, 246]
_EYE_R = [362, 382, 381, 380, 374, 373, 390, 249, 263, 466, 388, 387, 386, 385, 384, 398]
_BROW_L = [70, 63, 105, 66, 107, 55, 65, 52, 53, 46]
_BROW_R = [300, 293, 334, 296, 336, 285, 295, 282, 283, 276]
_NOSE = [1, 2, 4, 5, 98, 327, 94, 195]
_MOUTH = [61, 291, 0, 17, 13, 14, 37, 267, 84, 314]

S_MIN, S_MAX = 0.6, 1.6          # 가로·세로 최종 배율 한계
ROT_MAX = 25.0                   # 도
MOVE_MAX = 1.0                   # 옮기기 한계 = 영역 큰 반지름만큼 (턱·볼은 0.7배)
# 이마 (2.7.11 에서 방식 바꿈). 동그라미 = 이마: 위 끝이 헤어라인, 아래 끝이 눈썹 바로 위.
#   이마 높이(dy): 헤어라인을 내리면(+) 이마 살은 눈썹 위까지 고르게 눌리고, 헤어라인 위 머리카락은 위로 길게 늘어나요.
#   눈썹선(동그라미 아래 끝)부터 아래는 전혀 안 움직여요. 접히지 않는 식(한 방향으로만 늘고 줄어듦)이라 크게 움직여도 돼요.
FOREHEAD_DOWN = 1.0              # 헤어라인 내리기 한계(반지름 대비) = 이마 높이의 절반까지
FOREHEAD_UP = 0.6                # 헤어라인 올리기 한계
FOREHEAD_SIDE = 0.35             # 이마 좌우 한계
FOREHEAD_REACH = 3.0             # 헤어라인 위로 머리카락이 늘어나는 범위(반지름 대비)
FOREHEAD_LAT = (1.5, 3.4)        # 가로 범위: 이 안쪽은 전부 같이 움직이고, 바깥으로 서서히 0
# 이마 너비·좌우는 눈썹 아래(눈썹·눈)가 같이 끌려가지 않게 막아요: 동그라미 가운데 기준 위 0.2배부터 줄어 아래 0.9배에서 0
GUARD = {'forehead': (-0.2, 0.9)}


def _ss(x):
    x = np.clip(x, 0, 1)
    return x * x * (3 - 2 * x)


def _zone(pts, rt, up, pad_x, pad_y, min_ratio, min_r):
    u = pts @ rt
    v = pts @ up
    cu, cv_ = (u.min() + u.max()) / 2, (v.min() + v.max()) / 2
    rx = max((u.max() - u.min()) / 2 * pad_x, min_r)
    ry = max((v.max() - v.min()) / 2 * pad_y, min_ratio * rx)
    return cu * rt + cv_ * up, rx, ry


def _ramp(t):
    """0→1 로 가는 오름: 직선 6 + 부드러운 곡선 4. 기울기가 고르게(최대 1.2) 나와서 한 곳만 심하게 눌리지 않아요."""
    t = np.clip(t, 0, 1)
    return 0.6 * t + 0.4 * t * t * (3 - 2 * t)


def _ramp_d(t):
    return np.where((t > 0) & (t < 1), 0.6 + 2.4 * t * (1 - t), 0.0)


_BROW_TOP = [70, 63, 105, 66, 107, 300, 293, 334, 296, 336]
_SKIN_PTS = [50, 280, 205, 425, 6, 197, 199, 175, 9, 151, 118, 347, 101, 330]   # 볼 · 콧등 · 턱 · 미간


def forehead_zone(u8, L):
    """이마 동그라미(가운데 px, 반지름 px, 그림에서 찾았는지). 위 끝 = 헤어라인, 아래 끝 = 눈썹 바로 위.
    MediaPipe 의 얼굴 맨 위 점은 만화 그림에서 이마 한가운데쯤에 찍혀서(헤어라인보다 한참 아래) 못 써요.
    그래서 눈썹 위에서 위쪽으로 '살색이 이어지는 높이'를 세로줄마다 재고, 여러 줄이 같은 높이로 모이는 곳을 헤어라인으로 봐요
    (앞머리가 덮은 줄은 바로 끊기고, 이마가 드러난 줄만 헤어라인까지 올라감). 못 찾으면 눈썹 위로 얼굴 높이의 27% 를 어림."""
    L = np.asarray(L, np.float32)
    chin, top = L[152], L[10]
    fh = float(np.linalg.norm(top - chin))
    up = (top - chin) / fh
    rt = np.array([-up[1], up[0]], np.float32)
    bv = (L[_BROW_TOP] - chin) @ up
    bu = (L[_BROW_TOP] - chin) @ rt
    base_v = float(bv.max()) + 0.02 * fh                 # 가장 높은 눈썹 점 바로 위
    u0, u1 = float(bu.min()), float(bu.max())
    found = None
    try:
        if u8 is not None:
            h, w = u8.shape[:2]
            lab = cv2.cvtColor(np.ascontiguousarray(u8[..., :3]), cv2.COLOR_RGB2LAB).astype(np.float32)
            pr = max(2, int(0.02 * fh))
            pal = []
            for i in _SKIN_PTS:                          # 살색 견본 (선이 지나가는 조각은 뺌)
                x, y = int(L[i][0]), int(L[i][1])
                if pr <= x < w - pr and pr <= y < h - pr:
                    pt = lab[y - pr:y + pr + 1, x - pr:x + pr + 1].reshape(-1, 3)
                    if pt[:, 0].std() < 9:
                        pal.append(np.median(pt, axis=0))
            if len(pal) >= 3:
                pal = np.array(pal, np.float32)
                step = max(1.0, fh / 400.0)
                nu = int((u1 - u0) / step) + 1
                nv = int(0.6 * fh / step)
                U = u0 + np.arange(nu, dtype=np.float32) * step
                V = base_v + np.arange(nv, dtype=np.float32) * step
                px = chin[0] + U[None, :] * rt[0] + V[:, None] * up[0]
                py = chin[1] + U[None, :] * rt[1] + V[:, None] * up[1]
                inside = (px >= 0) & (px < w - 1) & (py >= 0) & (py < h - 1)
                strip = cv2.remap(lab, px.astype(np.float32), py.astype(np.float32), cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
                df = strip[:, :, None, :] - pal[None, None, :, :]
                wl = np.where(df[..., 0] < 0, 0.3, 0.6)  # 머리카락 그늘이 진 이마는 볼보다 어두움 → 어두운 쪽은 너그럽게
                d = np.sqrt((df[..., 0] * wl) ** 2 + df[..., 1] ** 2 + df[..., 2] ** 2).min(-1)
                skin = ((d < 13) & inside).astype(np.uint8)
                k = max(1, int(0.012 * fh / step)) * 2 + 1
                skin = cv2.morphologyEx(skin, cv2.MORPH_CLOSE, np.ones((k, k), np.uint8))   # 이마를 가로지르는 가는 머리카락 선은 메움
                win = max(2, int(0.035 * fh / step))
                cs = np.cumsum(np.vstack([np.zeros((1, nu), np.float32), skin.astype(np.float32)]), axis=0)
                hair = (cs[win:] - cs[:-win]) / win < 0.35
                first = np.where(hair.any(axis=0), hair.argmax(axis=0), nv)     # nv = 끝까지 살색(화면 밖으로 나감 등) → 못 믿음
                hts = first.astype(np.float32) * step
                cand = (hts >= 0.10 * fh) & (hts <= 0.45 * fh) & (first < nv - win)
                if cand.sum() >= max(4, 0.12 * nu):
                    hs = np.sort(hts[cand])
                    band = 0.05 * fh                     # 같은 높이(±2.5%)에 가장 많은 줄이 모인 곳
                    cnt = np.searchsorted(hs, hs + band, side='right') - np.arange(len(hs))
                    i0 = int(cnt.argmax())
                    if cnt[i0] >= max(4, 0.12 * nu):
                        lo, hi = hs[i0], hs[i0] + band
                        sel = cand & (hts >= lo) & (hts <= hi)
                        found = (float(np.median(hts[sel])) + 0.015 * fh, float(np.median(U[sel])))
    except Exception:
        found = None
    if found:
        H, uc = found
    else:
        H, uc = 0.27 * fh, float((u0 + u1) / 2)
    r = H / 2
    c = chin + uc * rt + (base_v + r) * up
    return c, r, bool(found)


def auto_zones(L, w, u8=None):
    """얼굴 랜드마크(픽셀) → 부위 영역(비율 좌표). 얼굴이 너무 작으면 None. u8: 같은 크기의 그림(이마 헤어라인을 찾는 데 씀)."""
    if L is None or len(L) < 468:
        return None
    L = np.asarray(L, np.float32)
    chin, top = L[152], L[10]
    fh = float(np.linalg.norm(top - chin))
    if fh < 24:
        return None
    up = (top - chin) / fh
    rt = np.array([-up[1], up[0]], np.float32)
    ang = math.atan2(float(rt[1]), float(rt[0]))
    if abs(ang) > math.pi / 2:                      # 거꾸로 잡힌 축은 바로 세움
        ang += math.pi if ang < 0 else -math.pi
    z = {}

    def put(name, c, rx, ry):
        z[name] = dict(c=[float(c[0]) / w, float(c[1]) / w], rx=float(rx) / w, ry=float(ry) / w, ang=float(ang))

    m = 0.025 * fh
    for name, idx in (('eye_l', _EYE_L), ('eye_r', _EYE_R)):
        c, rx, ry = _zone(L[idx], rt, up, 1.45, 2.2, 0.62, 2 * m)
        put(name, c, rx, ry)
    for name, idx in (('brow_l', _BROW_L), ('brow_r', _BROW_R)):
        c, rx, ry = _zone(L[idx], rt, up, 1.15, 1.3, 0.3, 2 * m)
        put(name, c, rx, ry)
    c, rx, ry = _zone(L[_NOSE], rt, up, 1.25, 1.1, 0.7, 2 * m)
    put('nose', c, rx, ry)
    c, rx, ry = _zone(L[_MOUTH], rt, up, 1.25, 1.5, 0.45, 2.5 * m)
    put('mouth', c, rx, ry)
    r = 0.17 * fh
    put('chin', chin + up * 0.05 * fh, r, r)
    # 이마: 동그라미 = 이마(위 끝 헤어라인 ~ 아래 끝 눈썹 바로 위). 헤어라인은 그림에서 찾음
    fc, fr, _hit = forehead_zone(u8, L)
    put('forehead', fc, fr, fr)
    r = 0.2 * fh
    put('jaw_l', L[172], r, r); put('jaw_r', L[397], r, r)
    put('cheek_l', L[132], r, r); put('cheek_r', L[361], r, r)
    # 그림 왼쪽에 보이는 쪽이 _l 이 되게 (얼굴이 뒤집혀 잡혀도 이름과 화면이 맞도록)
    for a, b in (('eye_l', 'eye_r'), ('brow_l', 'brow_r'), ('jaw_l', 'jaw_r'), ('cheek_l', 'cheek_r')):
        ca = np.array(z[a]['c']) * w
        cb = np.array(z[b]['c']) * w
        if float((cb - ca) @ np.array([math.cos(ang), math.sin(ang)])) < 0:
            z[a], z[b] = z[b], z[a]
    return z


def guess_zones(w, h):
    """얼굴을 못 찾았을 때 화면에 띄울 임시 배치 (사용자가 자리를 맞춘 것만 실제로 적용)."""
    W = 1.0
    asp = h / float(w)
    cx, cy = 0.5 * W, min(0.42 * asp, 0.5)
    f = 0.3 * min(1.0, asp)                         # 얼굴 높이 어림
    z = {}

    def put(name, x, y, rx, ry):
        z[name] = dict(c=[cx + x * f, cy + y * f], rx=rx * f, ry=ry * f, ang=0.0, guess=True)

    put('eye_l', -0.24, -0.08, 0.15, 0.085); put('eye_r', 0.24, -0.08, 0.15, 0.085)
    put('brow_l', -0.25, -0.22, 0.16, 0.05); put('brow_r', 0.25, -0.22, 0.16, 0.05)
    put('nose', 0.0, 0.14, 0.09, 0.08); put('mouth', 0.0, 0.3, 0.16, 0.075)
    put('chin', 0.0, 0.47, 0.17, 0.17)
    put('forehead', 0.0, -0.36, 0.13, 0.13)
    put('jaw_l', -0.3, 0.33, 0.2, 0.2); put('jaw_r', 0.3, 0.33, 0.2, 0.2)
    put('cheek_l', -0.4, 0.12, 0.2, 0.2); put('cheek_r', 0.4, 0.12, 0.2, 0.2)
    return z


def merge_zones(auto, user, w, h):
    """자동 영역 + 사용자가 맞춘 영역. 반환: (화면에 보낼 전체 영역, 실제로 적용해도 되는 이름 집합)"""
    base = auto if auto else guess_zones(w, h)
    out, usable = {}, set()
    for name, _lbl, _kind, _pair in PARTS:
        if _kind == 'sub':
            # 세부 점: 직접 맞춘 자리가 없으면 (맞춰진) 부모 영역을 따라감
            par = out.get(SUBS[name][0])
            zb = sub_zone(name, par) if par else {}
            if par and SUBS[name][0] in usable:
                usable.add(name)
        elif _kind == 'iris':
            # 눈동자: 여기서는 눈 가운데에 임시로 둠(쓸 수 없음). 그림에서 찾은 자리는 find_pupils 가 채워요.
            par = out.get(PUPILS[name])
            zb = {}
            if par:
                r = max(0.004, 0.3 * float(par['rx']))
                zb = dict(c=[float(par['c'][0]), float(par['c'][1])], rx=r, ry=r, ang=float(par.get('ang', 0.0) or 0.0), guess=True)
        else:
            zb = dict(base.get(name) or {})
        zu = (user or {}).get(name)
        if isinstance(zu, dict) and zu.get('c'):
            try:
                zb = dict(c=[float(zu['c'][0]), float(zu['c'][1])],
                          rx=max(0.004, float(zu.get('rx', zb.get('rx', 0.03)))),
                          ry=max(0.004, float(zu.get('ry', zb.get('ry', 0.03)))),
                          ang=float(zu.get('ang', zb.get('ang', 0.0)) or 0.0), user=True)
                if _kind == 'iris':
                    zb['ry'] = zb['rx']
                usable.add(name)
            except Exception:
                pass
        elif _kind not in ('sub', 'iris') and auto and name in auto:
            usable.add(name)
        if zb:
            out[name] = zb
    return out, usable


def find_pupils(zones, usable, full_u8, cache=None):
    """눈동자 자리를 그림에서 찾아 zones 에 채움(사용자가 직접 맞춘 눈동자는 그대로). 못 찾은 눈동자는 임시 자리(guess)로 남아요.
    full_u8: 원본 크기 그림. cache: 같은 눈 영역이면 다시 찾지 않게 하는 사전."""
    import gaze
    w = float(full_u8.shape[1])
    for name, par in PUPILS.items():
        z, pz = zones.get(name), zones.get(par)
        if not z or not pz or z.get('user') or par not in usable:
            continue
        key = (par, round(pz['c'][0], 4), round(pz['c'][1], 4), round(pz['rx'], 4), round(pz['ry'], 4), round(float(pz.get('ang', 0.0) or 0.0), 3))
        det = cache.get(key) if cache is not None else None
        if det is None:
            try:
                det = gaze.detect(full_u8, (pz['c'][0] * w, pz['c'][1] * w), pz['rx'] * w, pz['ry'] * w, float(pz.get('ang', 0.0) or 0.0)) or False
            except Exception:
                det = False
            if cache is not None:
                cache[key] = det
        if det:
            r = float(det[1]) / w
            zones[name] = dict(c=[float(det[0][0]) / w, float(det[0][1]) / w], rx=r, ry=r, ang=float(pz.get('ang', 0.0) or 0.0))
            usable.add(name)
    return zones, usable


def pupil_moves(zones, usable, tmap, w):
    """눈동자 옮기기 값 → gaze.apply 에 넘길 목록 [(이름, c, r, (dx, dy))] (원본 픽셀)"""
    moves = []
    for name in PUPILS:
        t = clean_t((tmap or {}).get(name), name)
        z = (zones or {}).get(name)
        if t is None or z is None or name not in usable:
            continue
        r = float(z['rx']) * w
        dx, dy = t['dx'] * w, t['dy'] * w
        dn = math.hypot(dx, dy)
        lim = IRIS_MOVE * r
        if dn > lim:
            dx, dy = dx * lim / dn, dy * lim / dn
        ang = float(z.get('ang', 0.0) or 0.0)
        ca, sa = math.cos(ang), math.sin(ang)
        moves.append((name, (z['c'][0] * w, z['c'][1] * w), r, (dx * ca - dy * sa, dx * sa + dy * ca)))
    return moves


def clean_t(t, name=None):
    """한 부위의 변형 값을 안전 범위로. 아무 변화도 없으면 None."""
    if not isinstance(t, dict):
        return None
    if name is not None and KIND.get(name) in ('soft', 'sub', 'iris'):
        t = dict(dx=t.get('dx', 0), dy=t.get('dy', 0), w=t.get('w', 0) if name in PINCH else 0)

    def f(k, lo, hi):
        try:
            v = float(t.get(k, 0) or 0)
        except Exception:
            v = 0.0
        return float(min(max(v, lo), hi)) if math.isfinite(v) else 0.0
    r = dict(dx=f('dx', -1, 1), dy=f('dy', -1, 1), s=f('s', -0.4, 0.6), w=f('w', -0.4, 0.6), h=f('h', -0.4, 0.6),
             rot=f('rot', -ROT_MAX, ROT_MAX))
    if abs(r['dx']) < 1e-5 and abs(r['dy']) < 1e-5 and all(abs(r[k]) < 1e-4 for k in ('s', 'w', 'h')) and abs(r['rot']) < 0.01:
        return None
    return r


def has_ops(fd):
    if not isinstance(fd, dict):
        return False
    return any(k in KIND and clean_t(v, k) is not None for k, v in (fd.get('t') or {}).items())


def apply(rgb, zones, usable, tmap):
    """rgb: float 0..1 (H,W,3). zones: merge_zones 결과(비율 좌표). tmap: {부위: 변형}.
    여러 부위의 움직임을 하나로 합쳐서 그림을 한 번만 다시 그려요(여러 번 그리면 흐려짐)."""
    h, w = rgb.shape[:2]
    ops = []
    for name, t in (tmap or {}).items():
        t = clean_t(t, name) if name in KIND else None
        z = zones.get(name) if zones else None
        if t is None or z is None or name not in usable:
            continue
        kind = KIND.get(name, 'rigid')
        if kind == 'iris':                          # 눈동자는 gaze.py 가 먼저 옮겨 둠
            continue
        c = np.array([z['c'][0] * w, z['c'][1] * w], np.float32)
        rx, ry = max(2.0, z['rx'] * w), max(2.0, z['ry'] * w)
        rmax = max(rx, ry)
        ang = float(z.get('ang', 0.0) or 0.0)
        e1 = np.array([math.cos(ang), math.sin(ang)], np.float32)
        e2 = np.array([-e1[1], e1[0]], np.float32)
        dx, dy = t['dx'] * w, t['dy'] * w
        dn = math.hypot(dx, dy)
        lim = (0.7 if kind in ('soft', 'sub') else MOVE_MAX) * rmax
        guard = (c, e2, GUARD[name][0] * rmax, GUARD[name][1] * rmax) if name in GUARD else None
        zc = c
        if name == 'forehead':
            # 이마 높이(dy)는 따로: 헤어라인을 내리고 올림. 좌우(dx)·너비(w)는 아래의 붓 방식 그대로
            d = float(np.clip(dy, -FOREHEAD_UP * rmax, FOREHEAD_DOWN * rmax))
            if abs(d) > 1e-6:
                ops.append(dict(kind='fore', ord=2, c=zc, e1=e1, e2=e2, r=rmax, d=d, reach=(FOREHEAD_REACH + 1.6) * rmax))
            dx, dy = float(np.clip(dx, -FOREHEAD_SIDE * rmax, FOREHEAD_SIDE * rmax)), 0.0
            dn = abs(dx)
            c = zc - 0.6 * rmax * e2                     # 좌우로 밀 때의 붓 중심은 헤어라인 쪽
        if dn > lim:
            dx, dy = dx * lim / dn, dy * lim / dn
            dn = lim
        if kind in ('soft', 'sub'):
            if name in PINCH and abs(t['w']) > 1e-4:
                # 가로로 좁히기·넓히기 (턱 끝 뾰족하게 / 넓게): 가운데 세로줄 쪽으로 모으거나 벌림.
                # 입까지 좁아지지 않게 위쪽으로는 범위를 짧게, 중심은 턱 끝 쪽으로 조금 내려 잡음
                off_v, ru, rv = PINCH_SHAPE.get(name, PINCH_SHAPE['chin'])
                pc = zc + (off_v * rmax) * e2
                ops.append(dict(kind='pinch', ord=2, c=pc, e1=e1, e2=e2, Ru=ru * rmax, Rv=rv * rmax,
                                w=float(np.clip(t['w'], -0.4, 0.6)), reach=ru * rmax, guard=guard))
            if dn > 1e-6:
                # 붓으로 민 것처럼: 가운데가 가장 많이. 접히지 않게 붓 크기를 움직임에 맞춰 넓힘
                R = max((1.5 if name == 'forehead' else 1.0) * rmax, 2.2 * dn)
                ax = float(SUB_WIDE.get(name, 1.0))
                ops.append(dict(kind='soft', ord=0 if kind == 'sub' else 2, c=c + dx * e1 + dy * e2, e1=e1, e2=e2,
                                R=R, ax=ax, dx=dx, dy=dy, reach=R * ax, guard=guard))
            continue
        sx = float(np.clip((1 + t['s']) * (1 + t['w']), S_MIN, S_MAX))
        sy = float(np.clip((1 + t['s']) * (1 + t['h']), S_MIN, S_MAX))
        ph = math.radians(t['rot'])
        # 영역 둘레가 가장 많이 움직이는 거리 → 그 2.4배 넓이의 띠에 걸쳐 풀어야 그림이 접히지 않아요
        edge = dn + abs(sx - 1) * rx + abs(sy - 1) * ry + abs(ph) * rmax
        B = float(max(0.9 * rmax, 2.4 * edge, 4.0))
        ops.append(dict(kind='rigid', ord=1, c0=c, c=c + dx * e1 + dy * e2, e1=e1, e2=e2, rx=rx * sx, ry=ry * sy, B=B,
                        sx=sx, sy=sy, cs=math.cos(ph), sn=math.sin(ph), reach=max(rx * sx, ry * sy) + B))
    if not ops:
        return rgb
    x0 = int(max(0, min(o['c'][0] - o['reach'] for o in ops) - 2))
    y0 = int(max(0, min(o['c'][1] - o['reach'] for o in ops) - 2))
    x1 = int(min(w, max(o['c'][0] + o['reach'] for o in ops) + 3))
    y1 = int(min(h, max(o['c'][1] + o['reach'] for o in ops) + 3))
    if x1 - x0 < 2 or y1 - y0 < 2:
        return rgb
    yy, xx = np.mgrid[y0:y1, x0:x1].astype(np.float32)
    # 결과 그림의 각 점이 원래 그림 어디에서 오는지를 바로 계산 (옮겨 간 자리 기준). 되풀이 계산이 없어서 큰 값에서도 깨지지 않아요.
    # 부위를 하나씩 차례로 이어 붙여요. 겹친 부위끼리 값을 그냥 더하면 그림이 접혀요.
    # 순서: 세부 점(눈머리·입꼬리…) → 이목구비 통째(눈·입…) → 윤곽(턱·볼). 세부 점을 먼저 해야 눈을 옮기거나 키울 때 같이 따라가요.
    ops.sort(key=lambda o: o['ord'])
    X, Y = xx.copy(), yy.copy()
    for o in reversed(ops):
        ox, oy = X - o['c'][0], Y - o['c'][1]
        u = ox * o['e1'][0] + oy * o['e1'][1]
        v = ox * o['e2'][0] + oy * o['e2'][1]
        gk = 1.0
        if o.get('guard') is not None:
            gc, ge, g0, g1 = o['guard']
            gk = 1 - _ss(((X - gc[0]) * ge[0] + (Y - gc[1]) * ge[1] - g0) / max(g1 - g0, 1e-3))
        if o['kind'] == 'fore':
            # 이마 높이. v: 동그라미 가운데에서 아래로(+). 헤어라인 = -r, 눈썹선 = +r.
            # 원래 자리 v 의 점은 v + D·g(v) 로 감: g = 헤어라인에서 1, 눈썹선에서 0, 헤어라인 위로 T 만큼 올라가면 0.
            # 여기서는 거꾸로(옮겨 간 자리 → 원래 자리) 풀어야 해서 뉴턴법으로 몇 번 되풀이해요(한 방향으로만 늘고 줄어서 답이 하나).
            r = o['r']
            la, lb = FOREHEAD_LAT
            lat = 1 - _ss((np.abs(u) / r - la) / (lb - la))
            # 줄마다: 헤어라인에서 위로 그림 끝까지 남은 거리. 머리가 잘린 그림은 그 안에서만 늘리고 줄임
            qx = o['c'][0] + u * o['e1'][0] - r * o['e2'][0]
            qy = o['c'][1] + u * o['e1'][1] - r * o['e2'][1]
            ddx, ddy = -o['e2'][0], -o['e2'][1]
            with np.errstate(divide='ignore', invalid='ignore'):
                tx = np.where(ddx > 1e-6, (w - 1 - qx) / ddx, np.where(ddx < -1e-6, -qx / ddx, np.inf))
                ty = np.where(ddy > 1e-6, (h - 1 - qy) / ddy, np.where(ddy < -1e-6, -qy / ddy, np.inf))
            T = np.clip(np.minimum(np.minimum(tx, ty) - 1.0, FOREHEAD_REACH * r), 1e-3, None).astype(np.float32)
            if o['d'] > 0:
                D = np.minimum(o['d'] * lat, 1.0 * T)        # 위쪽 머리카락이 2배 넘게 늘어나지 않게
            else:
                D = -np.minimum(-o['d'] * lat, 0.5 * T)      # 위쪽 머리카락이 절반 넘게 눌리지 않게
            vs = v.copy()
            for _ in range(8):
                t_in = (vs + r) / (2 * r)
                t_up = (-r - vs) / T
                g = np.where(vs > r, 0.0, np.where(vs >= -r, 1 - _ramp(t_in), 1 - _ramp(t_up)))
                gd = np.where(vs > r, 0.0, np.where(vs >= -r, -_ramp_d(t_in) / (2 * r), _ramp_d(t_up) / T))
                vs = vs - (vs + D * g - v) / np.maximum(1 + D * gd, 0.2)
            du, dv = 0.0, (vs - v).astype(np.float32)
        elif o['kind'] == 'soft':
            k = np.clip(1 - ((u / o['ax']) ** 2 + v * v) / (o['R'] * o['R']), 0, 1) ** 2 * gk
            du, dv = -o['dx'] * k, -o['dy'] * k
        elif o['kind'] == 'pinch':
            k = np.clip(1 - (u / o['Ru']) ** 2 - (v / o['Rv']) ** 2, 0, 1) ** 2 * gk
            du, dv = u / (1 + o['w'] * k) - u, 0.0
        else:
            # 옮겨 간 영역 안에서의 좌표 → 돌린 것을 되돌리고 → 배율을 되돌리면 원래 영역 안 좌표
            ur = u * o['cs'] + v * o['sn']
            vr = -u * o['sn'] + v * o['cs']
            q_in = np.sqrt((ur / o['rx']) ** 2 + (vr / o['ry']) ** 2)
            q_out = np.sqrt((ur / (o['rx'] + o['B'])) ** 2 + (vr / (o['ry'] + o['B'])) ** 2)
            a = np.clip(1 - q_out, 0, 1)
            k = _ss(a / np.maximum(a + np.maximum(q_in - 1, 0), 1e-6))
            su, sv = ur / o['sx'], vr / o['sy']
            off = o['c0'] - o['c']
            du = (su + off[0] * o['e1'][0] + off[1] * o['e1'][1] - u) * k
            dv = (sv + off[0] * o['e2'][0] + off[1] * o['e2'][1] - v) * k
        X = X + du * o['e1'][0] + dv * o['e2'][0]
        Y = Y + du * o['e1'][1] + dv * o['e2'][1]
    Dx, Dy = X - xx, Y - yy
    # 화면 가장자리: 밖에서 끌어올 그림이 없으니, 가장자리까지 남은 거리의 절반보다 멀리서는 못 끌어오게 해요.
    # (예전에는 가장자리 6px 띠만 통째로 멈췄는데, 이마처럼 넓게 움직이면 그 띠 옆이 계단처럼 찢어졌음)
    # 가장자리를 따라 미끄러지는 방향은 막지 않아요.
    ex = np.minimum(xx, w - 1 - xx) * 0.5
    ey = np.minimum(yy, h - 1 - yy) * 0.5
    Dx = np.clip(Dx, -ex, ex)
    Dy = np.clip(Dy, -ey, ey)
    src = np.ascontiguousarray(rgb.astype(np.float32))
    patch = cv2.remap(src, (xx + Dx).astype(np.float32), (yy + Dy).astype(np.float32), cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)
    out = src.copy()
    out[y0:y1, x0:x1] = np.clip(patch, 0, 1)
    return out
