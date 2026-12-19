"""그래픽카드(DirectML / CUDA) 사용 관리.
- DmlExecutionProvider 는 dwpose·sam2·lama 등 복합 모델에서 네이티브 Access Violation(0xC0000005) 강제 종료를 일으키므로
  복합 비전 모델(head/ai/selector)은 DirectML 을 쓰지 않고 CPU(또는 CUDA)로 안정 실행합니다.
- 2배 확대(Real-ESRGAN)는 설정에서 그래픽카드 가속을 켰을 때 DirectML/CUDA 를 사용하며,
  만약 작업 중 비정상 종료되면 다음 실행 시 자동으로 CPU 모드로 전환합니다."""
import os
import threading

HERE = os.path.dirname(os.path.abspath(__file__))
MARK = os.path.join(HERE, '.그래픽카드_사용중')
LOCK = threading.RLock()
USE = False
_marked = False


def uses_gpu(sess):
    try:
        return sess.get_providers()[0] != 'CPUExecutionProvider'
    except Exception:
        return False


def gpu_providers(allow_dml=True):
    """시도할 그래픽카드 실행 장치 (끄면 빈 목록 → CPU 만).
    allow_dml=False 이면 DirectML 크래시 방지용으로 CUDA 만 허용하고 없으면 CPU 를 씁니다."""
    if not USE:
        return []
    import onnxruntime as ort
    avail = ort.get_available_providers()
    cand = ('CUDAExecutionProvider', 'DmlExecutionProvider') if allow_dml else ('CUDAExecutionProvider',)
    return [p for p in cand if p in avail]


def mark():
    """그래픽카드로 추론을 돌리기 직전 표시 파일을 남김. 정상 종료하면 지움."""
    global _marked
    if _marked:
        return
    _marked = True
    try:
        with open(MARK, 'w', encoding='utf-8') as f:
            f.write(str(os.getpid()))
    except Exception:
        pass


def unmark():
    global _marked
    _marked = False
    try:
        if os.path.exists(MARK):
            os.remove(MARK)
    except Exception:
        pass


def crashed_last_time():
    """지난번에 그래픽카드를 쓰던 중 강제 종료되었는지 확인."""
    return os.path.exists(MARK)
