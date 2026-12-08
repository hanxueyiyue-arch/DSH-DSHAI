#!/usr/bin/env python3
"""细粒度情绪：emotion2vec_base_finetuned（ModelScope pipeline）。

用法：python audio_emotion.py <wav> <model_dir>
输出：{emotion, emotionZh, scores:{label:score}, engine}
"""
import json
import os
import sys

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

LABELS_ZH = {
    "angry": "生气",
    "happy": "愉快",
    "sad": "悲伤",
    "neutral": "平静",
    "disgusted": "厌恶",
    "fearful": "恐惧",
    "surprised": "惊讶",
    "other": "其他",
    "unknown": "未知",
}


def norm(label: str) -> str:
    text = str(label)
    if "/" in text:
        text = text.rsplit("/", 1)[-1]
    return text.strip().lower()


def main() -> int:
    wav, model_dir = sys.argv[1], sys.argv[2]
    os.environ.setdefault("MODELSCOPE_CACHE", os.path.join(os.path.expanduser("~/.dshai/audio-tools"), "demucs-whisper", "models", "ms"))
    from modelscope.pipelines import pipeline

    pipe = pipeline(task="emotion-recognition", model=model_dir)
    result = pipe(wav)
    row = result[0] if result else {}
    labels = row.get("labels") or []
    scores = row.get("scores") or []
    pairs = sorted(zip(labels, scores), key=lambda pair: pair[1], reverse=True)
    top = norm(pairs[0][0]) if pairs else None
    print(json.dumps({
        "emotion": top,
        "emotionZh": LABELS_ZH.get(top, top),
        "scores": {norm(label): round(float(score), 3) for label, score in pairs[:6]},
        "engine": "emotion2vec-base-finetuned",
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
