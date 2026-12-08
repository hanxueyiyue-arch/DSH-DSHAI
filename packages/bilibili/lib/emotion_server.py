#!/usr/bin/env python3
"""emotion2vec 常驻服务：启动时加载一次模型，之后每次请求只推理。

用法：python emotion_server.py <model_dir> --serve <port>
HTTP:
  GET  /health          -> {"ok":true,"ready":bool,"engine":"..."}
  POST /emotion         body {"wav": "绝对路径"} -> 情绪 JSON
"""
import json
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

LABELS_ZH = {
    "angry": "生气", "happy": "愉快", "sad": "悲伤", "neutral": "平静",
    "disgusted": "厌恶", "fearful": "恐惧", "surprised": "惊讶",
    "other": "其他", "unknown": "未知",
}

_MODEL = None
_LOCK = threading.Lock()


def norm(label: str) -> str:
    text = str(label)
    if "/" in text:
        text = text.rsplit("/", 1)[-1]
    return text.strip().lower()


def load(model_dir: str):
    global _MODEL
    os.environ.setdefault("MODELSCOPE_CACHE", os.path.join(os.path.expanduser("~/.dshai/audio-tools"), "demucs-whisper", "models", "ms"))
    from modelscope.pipelines import pipeline
    _MODEL = pipeline(task="emotion-recognition", model=model_dir)


def infer(wav: str) -> dict:
    with _LOCK:
        result = _MODEL(wav)
    row = result[0] if result else {}
    labels = row.get("labels") or []
    scores = row.get("scores") or []
    pairs = sorted(zip(labels, scores), key=lambda pair: pair[1], reverse=True)
    top = norm(pairs[0][0]) if pairs else None
    return {
        "emotion": top,
        "emotionZh": LABELS_ZH.get(top, top),
        "scores": {norm(label): round(float(score), 3) for label, score in pairs[:6]},
        "engine": "emotion2vec-base-finetuned",
    }


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _send(self, payload: dict, code: int = 200):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.startswith("/health"):
            self._send({"ok": True, "ready": _MODEL is not None, "engine": "emotion2vec-base-finetuned"})
        else:
            self._send({"ok": False, "error": "not found"}, 404)

    def do_POST(self):
        if not self.path.startswith("/emotion"):
            self._send({"ok": False, "error": "not found"}, 404)
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
            payload = json.loads(self.rfile.read(length) or b"{}")
            wav = payload.get("wav") or ""
            if not wav or not os.path.exists(wav):
                self._send({"ok": False, "error": "wav not found"}, 400)
                return
            self._send({"ok": True, "result": infer(wav)})
        except Exception as error:  # noqa: BLE001
            self._send({"ok": False, "error": str(error)[:200]}, 500)


def main() -> int:
    model_dir = sys.argv[1]
    port = int(sys.argv[3]) if len(sys.argv) > 3 and sys.argv[2] == "--serve" else 18082
    load(model_dir)
    print(f"emotion2vec serving on 127.0.0.1:{port}", flush=True)
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
