#!/usr/bin/env python3
"""音乐视频歌词转写：Demucs 分离人声 → faster-whisper 转写。

用法：python lyrics.py <wav> <work_dir> <models_dir>
输出（stdout 最后一行）：{"segments":[{from,to,text}], "text": "...", "engine": "...", "language": "...", "elapsedMs": n}
"""
import json
import os
import subprocess
import sys
import time


def main() -> int:
    os.environ.setdefault("HF_HOME", os.path.join(os.path.expanduser("~/.dshai/audio-tools"), "demucs-whisper", "models", "demucs", "hf"))
    # Windows 重定向 stdout 时默认用本地编码（GBK），这里强制 UTF-8，避免中文/日文被 Node 读成乱码。
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    wav, work_dir, models_dir = sys.argv[1], sys.argv[2], sys.argv[3]
    model_name = sys.argv[4] if len(sys.argv) > 4 else 'medium'
    started = time.time()
    os.makedirs(work_dir, exist_ok=True)
    os.environ.setdefault("TORCH_HOME", os.path.join(models_dir, "demucs"))

    # 1) 分离人声
    subprocess.run(
        [sys.executable, "-m", "demucs", "--two-stems=vocals", "-n", "htdemucs", "--out", work_dir, wav],
        check=True,
        capture_output=True,
    )
    stem = os.path.splitext(os.path.basename(wav))[0]
    vocals = os.path.join(work_dir, "htdemucs", stem, "vocals.wav")
    if not os.path.exists(vocals):
        raise SystemExit("demucs 没有产出 vocals.wav")

    # 2) 转写人声
    from faster_whisper import WhisperModel

    model = WhisperModel(
        model_name,
        device="cpu",
        compute_type="int8",
        download_root=os.path.join(models_dir, "whisper"),
    )
    segments, info = model.transcribe(vocals, vad_filter=True, beam_size=5)
    rows = []
    for seg in segments:
        text = str(seg.text or "").strip()
        if not text:
            continue
        rows.append({"from": round(float(seg.start), 2), "to": round(float(seg.end), 2), "text": text})
    print(json.dumps({
        "segments": rows,
        "text": " ".join(row["text"] for row in rows),
        "engine": f"demucs-htdemucs + faster-whisper-{model_name}",
        "language": getattr(info, "language", None),
        "elapsedMs": int((time.time() - started) * 1000),
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
