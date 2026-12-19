"""눈동자 옮기기 (한장 편집 > 체형·얼굴 > 얼굴 만지기 > 눈).
눈동자만 오려서(레이어) 옮기고, 눈동자가 있던 자리는 흰자로 메워요. 눈꺼풀·속눈썹·앞머리는 건드리지 않아요.

- 눈동자 찾기(detect): 만화 그림은 얼굴 인식의 눈동자 점이 잘 안 맞아서 색으로 직접 찾아요.
  확실하지 않으면 못 찾은 것으로 두고(None), 사용자가 동그라미를 직접 눈동자에 맞춰요.
- 오려 내기(_segment): 동그라미(가운데 c, 반지름 r) 안쪽을 씨앗으로 색이 이어진 덩어리를 오려 냄(GrabCut).
- 빈자리: 'lama' = AI 로 메움(머리 줄일 때와 같은 방식) / 'cheap' = 끄는 동안만 쓰는 빠른 메우기 / 'none' = 메우지 않음(사용자가 직접 칠함).
- 옮긴 눈동자는 '눈 안쪽'(눈동자 자리 + 이어진 흰자)에만 그려요. 눈꺼풀 밖으로 나가지 않게.
- 계산은 항상 원본 크기에서 하고, 미리보기에는 줄여서 붙여요(미리보기와 실제 결과가 같게)."""
import math
import numpy as np
import cv2


def _el(k):
    k = max(3, int(k) | 1)
    return cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k, k))


def _segment(roi_u8, cx, cy, r):
    """roi 안에서 (cx, cy, r) 동그라미에 걸친 눈동자 덩어리(bool). 못 찾으면 None."""
    hh, ww = roi_u8.shape[:2]
    if not (0 <= int(round(cx)) < ww and 0 <= int(round(cy)) < hh) or r < 2.5:
        return None
    yy, xx = np.mgrid[0:hh, 0:ww].astype(np.float32)
    q = np.hypot(xx - cx, yy - cy) / r
    gm = np.full((hh, ww), cv2.GC_BGD, np.uint8)
    gm[q < 1.35] = cv2.GC_PR_BGD
    gm[q < 0.95] = cv2.GC_PR_FGD
    gm[q < 0.35] = cv2.GC_FGD
    if (gm == cv2.GC_BGD).sum() < 20 or (gm == cv2.GC_FGD).sum() < 4:
        return None
    bg, fg = np.zeros((1, 65)), np.zeros((1, 65))
    try:
        cv2.setRNGSeed(7)                       # 미리보기·저장 때마다 결과가 달라지지 않게
        cv2.grabCut(np.ascontiguousarray(roi_u8), gm, None, bg, fg, 4, cv2.GC_INIT_WITH_MASK)
    except Exception:
        return None
    I = ((gm == cv2.GC_FGD) | (gm == cv2.GC_PR_FGD)).astype(np.uint8)
    # 머리카락 한 올이 눈동자를 가르고 지나가면 덩어리가 둘로 나뉨 → 동그라미 안에 있는 덩어리는 다 가져감
    n, lb, st, cen = cv2.connectedComponentsWithStats(I, connectivity=8)
    disk = math.pi * r * r
    keep = np.zeros(I.shape, bool)
    for i in range(1, n):
        if st[i, cv2.CC_STAT_AREA] >= 0.03 * disk and math.hypot(cen[i][0] - cx, cen[i][1] - cy) < 0.95 * r:
            keep |= lb == i
    area = float(keep.sum()) / disk
    if area < 0.12 or area > 1.9:
        return None
    return keep


def _roi(shape, c, r, pad):
    h, w = shape[:2]
    R = int(math.ceil(pad * r)) + 2
    x0, y0 = max(0, int(c[0]) - R), max(0, int(c[1]) - R)
    x1, y1 = min(w, int(c[0]) + R + 1), min(h, int(c[1]) + R + 1)
    return x0, y0, x1, y1


def _cand(lab, qe, ey):
    """눈동자일 법한 곳(0/1). 1) 눈 둘레(피부·머리카락·눈썹)에는 없는 색  2) 없으면 굵고 어두운 덩어리"""
    hh, ww = lab.shape[:2]
    sur = (qe > 1.3) & (qe < 2.3)
    ins = qe < 1.0
    if sur.sum() < 60 or ins.sum() < 60:
        return None
    px = lab[sur]
    if len(px) > 6000:
        px = px[:: len(px) // 6000 + 1]
    cv2.setRNGSeed(11)
    k = 7
    _, lbl, cen = cv2.kmeans(px.astype(np.float32), k, None, (cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER, 15, 1.0), 2, cv2.KMEANS_PP_CENTERS)
    cnt = np.bincount(lbl.ravel(), minlength=k)
    cen = cen[cnt > 0.01 * len(px)]
    Wt = np.array([0.5, 1.0, 1.0], np.float32)                # 밝기 차이는 절반만 (그림자 때문에)
    dmin = np.full((hh, ww), 1e9, np.float32)
    for c in cen:
        dmin = np.minimum(dmin, np.sqrt((((lab - c) * Wt) ** 2).sum(-1)))
    Lp = lab[..., 0]
    C = np.hypot(lab[..., 1] - 128, lab[..., 2] - 128)
    novel = (dmin > 24) & ~((C < 14) & (Lp > 140))            # 흰자(밝고 색이 옅음)는 뺌
    novel = cv2.morphologyEx(novel.astype(np.uint8), cv2.MORPH_OPEN, _el(max(3, 0.12 * ey))) > 0
    if (novel & ins).sum() >= 0.035 * ins.sum():
        return novel.astype(np.float32)
    # 눈 색이 머리카락·속눈썹과 같은 그림(검은 눈 등): 가는 선을 지우고 남는 굵고 어두운 덩어리
    Lin = Lp[ins]
    thr = min(float(np.percentile(Lin, 30)), 0.5 * float(np.percentile(Lp[sur], 60)))
    dark = (Lp < thr).astype(np.uint8)
    dark = cv2.morphologyEx(dark, cv2.MORPH_OPEN, _el(max(3, 0.45 * ey))) > 0
    if (dark & ins).sum() < 0.03 * ins.sum():
        return None
    return dark.astype(np.float32)


def detect(rgb_u8, ec, rx, ry, ang=0.0):
    """눈 영역(가운데 ec, 반지름 rx·ry 픽셀, 기울기 ang) 안에서 눈동자 동그라미를 찾음.
    만화 그림은 얼굴 인식의 눈동자 점이 잘 안 맞아서, 색으로 직접 찾아요:
    피부보다 뚜렷하게 진하거나 색이 다른 곳을 고른 뒤, '안은 꽉 차고 양옆은 비어 있는' 동그라미를 찾음.
    반환 (c(px), r(px), 점수) 또는 None"""
    h, w = rgb_u8.shape[:2]
    ec = (float(ec[0]), float(ec[1])); rx = float(rx); ry = float(ry)
    if rx < 6 or ry < 3:
        return None
    S = 44.0 / rx                                   # 눈 가로 반지름이 44px 이 되게 맞춰서 계산
    R = 1.7 * rx
    x0, y0 = max(0, int(ec[0] - R)), max(0, int(ec[1] - R)); x1, y1 = min(w, int(ec[0] + R) + 1), min(h, int(ec[1] + R) + 1)
    if x1 - x0 < 12 or y1 - y0 < 12:
        return None
    roi = cv2.resize(rgb_u8[y0:y1, x0:x1], None, fx=S, fy=S, interpolation=cv2.INTER_AREA if S < 1 else cv2.INTER_LINEAR)
    hh, ww = roi.shape[:2]
    lab = cv2.cvtColor(cv2.GaussianBlur(roi, (3, 3), 0), cv2.COLOR_RGB2LAB).astype(np.float32)
    cx, cy = (ec[0] - x0) * S, (ec[1] - y0) * S
    ex, ey = rx * S, ry * S
    yy, xx = np.mgrid[0:hh, 0:ww].astype(np.float32)
    ca, sa = math.cos(ang), math.sin(ang)
    u = (xx - cx) * ca + (yy - cy) * sa
    v = -(xx - cx) * sa + (yy - cy) * ca
    qe = np.sqrt((u / ex) ** 2 + (v / ey) ** 2)
    cand = _cand(lab, qe, ey)
    if cand is None:
        return None
    best = None
    inside = (qe < 1.0).astype(np.float32)
    for r in np.arange(0.42 * ey, min(1.5 * ey, 0.62 * ex) + 0.01, max(1.0, 0.06 * ey)):
        k = int(math.ceil(1.45 * r)) + 1
        ky, kx = np.mgrid[-k:k + 1, -k:k + 1].astype(np.float32)
        ku = kx * ca + ky * sa; kv = -kx * sa + ky * ca
        q = np.hypot(kx, ky) / r
        disk = (q < 0.92).astype(np.float32)
        side = ((q > 1.12) & (q < 1.45) & (np.abs(kv) < 0.55 * r)).astype(np.float32)
        lft = side * (ku < 0); rgt = side * (ku > 0)
        fin = cv2.filter2D(cand, -1, disk / disk.sum(), borderType=cv2.BORDER_CONSTANT)
        fl = cv2.filter2D(cand, -1, lft / max(1.0, lft.sum()), borderType=cv2.BORDER_CONSTANT)
        fr = cv2.filter2D(cand, -1, rgt / max(1.0, rgt.sum()), borderType=cv2.BORDER_CONSTANT)
        sc = fin - 0.5 * (fl + fr) - 0.25 * np.maximum(fl, fr)
        sc = sc + 0.06 * (r / ey)                   # 같은 값이면 큰 동그라미 (작은 동그라미는 눈동자 안 어디에나 들어감)
        sc = np.where(inside > 0, sc, -9)
        i = int(np.argmax(sc)); py, px = divmod(i, ww)
        if best is None or sc[py, px] > best[0]:
            best = (float(sc[py, px]), px, py, float(r), float(fin[py, px]))
    if best is None or best[4] < 0.5 or best[0] < 0.42:
        return None
    return (x0 + (best[1] + 0.5) / S - 0.5, y0 + (best[2] + 0.5) / S - 0.5), best[3] / S, best[0]


def _opening(roi_u8, plate, I, hole, cx, cy, r):
    """옮긴 눈동자를 그려도 되는 곳(눈 안쪽). 눈동자 자리 + 거기서 이어진 흰자.
    흰자 색은 눈동자 바로 양옆에서 가져와요(메운 바탕이 있으면 메운 자리 색도 같이)."""
    hh, ww = I.shape
    ref8 = roi_u8 if hole is None else (np.clip(plate, 0, 1) * 255 + 0.5).astype(np.uint8)
    lab = cv2.cvtColor(cv2.GaussianBlur(ref8, (3, 3), 0), cv2.COLOR_RGB2LAB).astype(np.float32)
    yy, xx = np.mgrid[0:hh, 0:ww].astype(np.float32)
    q = np.hypot(xx - cx, yy - cy) / r
    Id = cv2.dilate(I.astype(np.uint8), _el(max(3, 0.2 * r))) > 0
    side = (cv2.dilate(I.astype(np.uint8), _el(max(5, 1.1 * r))) > 0) & ~Id & (np.abs(yy - cy) < 0.45 * r)
    smp = lab[side] if hole is None else np.concatenate([lab[side], lab[hole & ~I] if (hole & ~I).any() else lab[side], lab[I]])
    if len(smp) < 12:
        return Id
    # 양옆에는 흰자 말고 피부·속눈썹도 섞여 있어서, 가장 밝고 색이 옅은 무리를 흰자로 봄
    cv2.setRNGSeed(5)
    k = 3
    _, lbl, cen = cv2.kmeans(smp.astype(np.float32), k, None, (cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER, 15, 1.0), 2, cv2.KMEANS_PP_CENTERS)
    cnt = np.bincount(lbl.ravel(), minlength=k)
    val = cen[:, 0] - 1.6 * np.hypot(cen[:, 1] - 128, cen[:, 2] - 128)
    val[cnt < 0.12 * len(smp)] = -1e9
    sc = cen[int(np.argmax(val))]
    Wt = np.array([0.35, 1.0, 1.0], np.float32)
    dE = np.sqrt((((lab - sc) * Wt) ** 2).sum(-1))
    okm = ((dE < 17) | I) & (q < 3.0)
    okm = cv2.morphologyEx(okm.astype(np.uint8), cv2.MORPH_CLOSE, _el(3))
    n, lb = cv2.connectedComponents(okm, connectivity=4)
    keep = np.unique(lb[I]); keep = keep[keep > 0]
    A = np.isin(lb, keep) | I
    return cv2.dilate(A.astype(np.uint8), _el(3)) > 0


def _fill(roi, hole, mode):
    import head
    if mode == 'cheap':
        return head._pushpull(roi, hole)
    # 미리보기 모드에서는 head.inpaint 가 빠른 메우기로 바뀌므로, 여기서는 잠깐 실제 저장 모드로 돌려서 AI 로 메움
    old_v, old_a = getattr(head._mode, 'v', None), getattr(head._mode, 'alpha', None)
    head.set_mode(None)
    try:
        return np.clip(head.inpaint(roi, hole), 0, 1).astype(np.float32)
    except Exception:
        return head._pushpull(roi, hole)
    finally:
        head.set_mode(old_v, old_a)


def prepare(full_u8, c, r, mode='lama'):
    """full_u8: 원본 크기 그림(uint8). 눈동자 레이어 + 눈동자를 지운 바탕 + 그려도 되는 곳. 못 찾으면 None."""
    x0, y0, x1, y1 = _roi(full_u8.shape, c, r, 3.6)
    roi_u8 = np.ascontiguousarray(full_u8[y0:y1, x0:x1, :3])
    if roi_u8.shape[0] < 8 or roi_u8.shape[1] < 8:
        return None
    roi = roi_u8.astype(np.float32) / 255.0
    cx, cy = float(c[0]) - x0, float(c[1]) - y0
    I = _segment(roi_u8, cx, cy, r)
    if I is None:
        return None
    plate, hole = roi, None
    if mode != 'none':
        hole = cv2.dilate(I.astype(np.uint8), _el(max(3.0, r * 0.22))) > 0
        plate = _fill(roi, hole, mode)
    A = _opening(roi_u8, plate, I, hole, cx, cy, r)
    return dict(box=(x0, y0, x1, y1), I=I, hole=hole, plate=plate, A=A, roi=roi, r=float(r))


def render(P, d):
    """눈동자를 d(dx, dy 원본 픽셀)만큼 옮긴 조각과, 바뀐 곳(0..1)."""
    roi = P['roi']
    hh, ww = roi.shape[:2]
    If = cv2.GaussianBlur(P['I'].astype(np.float32), (0, 0), 0.8)
    M = np.float32([[1, 0, d[0]], [0, 1, d[1]]])
    a = cv2.warpAffine(If, M, (ww, hh), flags=cv2.INTER_LINEAR)
    col = cv2.warpAffine(roi, M, (ww, hh), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)
    a = a * cv2.GaussianBlur(P['A'].astype(np.float32), (0, 0), 0.8)
    out = np.clip(P['plate'] * (1 - a[..., None]) + col * a[..., None], 0, 1)
    ch = a
    if P['hole'] is not None:
        hs = cv2.GaussianBlur(P['hole'].astype(np.float32), (0, 0), 1.5)
        ch = np.maximum(a, np.maximum(hs, P['hole'].astype(np.float32)))
    return out, np.clip(ch, 0, 1)


def apply(rgb, full_u8, moves, fill=True, quality='preview', cache=None):
    """rgb: 지금 작업 중인 크기의 그림(float 0..1). full_u8: 원본 크기 그림.
    moves: [(이름, c, r, (dx, dy))] 모두 원본 픽셀. quality: 'fast'(끄는 중) / 'preview' / 'bake'.
    cache: 준비한 것(오려 낸 눈동자·메운 바탕)을 다시 쓰는 사전. 눈동자를 끌 때마다 새로 메우지 않아요.
    반환 (그림, 못 찾은 이름 목록)"""
    missed = []
    out = None
    s = rgb.shape[1] / float(full_u8.shape[1])
    for name, c, r, d in moves:
        base = (name, round(float(c[0]), 1), round(float(c[1]), 1), round(float(r), 1))
        modes = ['none'] if not fill else (['lama', 'cheap'] if quality == 'fast' else ['lama'])
        P = None
        if cache is not None:
            for m in modes:
                if base + (m,) in cache:
                    P = cache[base + (m,)]
                    break
        if P is None:
            m = modes[-1]
            P = prepare(full_u8, c, r, m) or False
            if cache is not None:
                if len(cache) > 16:
                    cache.clear()
                cache[base + (m,)] = P
        if not P:
            missed.append(name)
            continue
        patch, ch = render(P, d)
        x0, y0, x1, y1 = P['box']
        if abs(s - 1.0) > 1e-6:
            tw, th = max(1, int(round((x1 - x0) * s))), max(1, int(round((y1 - y0) * s)))
            itp = cv2.INTER_AREA if s < 1 else cv2.INTER_LINEAR
            patch = cv2.resize(patch, (tw, th), interpolation=itp)
            ch = cv2.resize(ch, (tw, th), interpolation=itp)
            x0, y0 = int(round(x0 * s)), int(round(y0 * s))
            x1, y1 = min(rgb.shape[1], x0 + tw), min(rgb.shape[0], y0 + th)
            patch, ch = patch[:y1 - y0, :x1 - x0], ch[:y1 - y0, :x1 - x0]
        if x1 <= x0 or y1 <= y0:
            continue
        if out is None:
            out = rgb.copy()
        ch = ch[..., None]
        out[y0:y1, x0:x1] = out[y0:y1, x0:x1] * (1 - ch) + patch * ch
    return (rgb if out is None else out), missed
