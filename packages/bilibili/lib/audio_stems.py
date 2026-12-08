#!/usr/bin/env python3
"""四轨分离比例：Demucs 4-stem（vocals / drums / bass / other）。

用法：python audio_stems.py <wav> <workdir>
输出：{ratios:{vocals,drums,bass,other}, musicRatio, ambienceRatio, engine, elapsedMs}
"music" 用 drums+bass 近似，"ambience" 用 other 近似（人声/伴奏之外的音效与环境声）。
"""
import json
import os
import subprocess
import sys
import time

import numpy as np
import soundfile as sf

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")


def rms_db(x):
    v = float(np.sqrt(np.mean(np.asarray(x, dtype="float64") ** 2)))
    return 20 * np.log10(max(v, 1e-9))


def main() -> int:
    os.environ.setdefault("HF_HOME", os.path.join(os.path.expanduser("~/.dshai/audio-tools"), "demucs-whisper", "models", "demucs", "hf"))
    wav, work = sys.argv[1], sys.argv[2]
    started = time.time()
    os.makedirs(work, exist_ok=True)
    subprocess.run(
        [sys.executable, "-m", "demucs", "-n", "htdemucs", "--out", work, wav],
        check=True, capture_output=True,
    )
    stem = os.path.splitext(os.path.basename(wav))[0]
    root = os.path.join(work, "htdemucs", stem)
    data = {}
    for name in ("vocals", "drums", "bass", "other"):
        path = os.path.join(root, f"{name}.wav")
        y, sr = sf.read(path, dtype="float32")
        data[name] = y
    total = sum(float(np.sum(y ** 2)) for y in data.values()) or 1e-9
    ratios = {name: round(float(np.sum(y ** 2) / total), 3) for name, y in data.items()}
    music = ratios["drums"] + ratios["bass"]
    print(json.dumps({
        "ratios": ratios,
        "musicRatio": round(music, 3),
        "ambienceRatio": ratios["other"],
        "vocalsRatio": ratios["vocals"],
        "levelsDb": {name: round(rms_db(y), 1) for name, y in data.items()},
        "engine": "demucs-htdemucs-4stem",
        "elapsedMs": int((time.time() - started) * 1000),
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
