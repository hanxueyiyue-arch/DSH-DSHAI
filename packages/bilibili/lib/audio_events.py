#!/usr/bin/env python3
"""环境声事件：PANNs CNN14（AudioSet 527 类）。

用法：python audio_events.py <wav>
输出：{events:[{label,prob}], engine}
"""
import json
import os
import sys

import librosa
import numpy as np

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")


def main() -> int:
    wav = sys.argv[1]
    from panns_inference import AudioTagging, labels

    checkpoint = os.environ.get("PANNS_CHECKPOINT") or os.path.join(os.path.expanduser("~/.dshai/audio-tools"), "demucs-whisper", "models", "panns", "Cnn14_mAP=0.431.pth")
    model = AudioTagging(checkpoint_path=checkpoint, device="cpu")
    audio, _ = librosa.load(wav, sr=32000, mono=True)
    if len(audio) < 32000:
        print(json.dumps({"events": [], "error": "音频太短"}))
        return 0
    clipwise, _ = model.inference(audio[None, :])
    probs = clipwise[0]
    top = np.argsort(probs)[::-1][:10]
    events = [
        {"label": labels[i], "prob": round(float(probs[i]), 3)}
        for i in top
        if probs[i] >= 0.05
    ]
    print(json.dumps({"events": events, "engine": "panns-cnn14"}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
