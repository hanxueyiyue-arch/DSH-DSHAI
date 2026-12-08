#!/usr/bin/env python3
"""Whisper 精读转写（faster-whisper）。

用法：python whisper_transcribe.py <wav> <model> [lang]
输出：{segments, text, language, engine, elapsedMs}
"""
import json
import sys
import time

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")


def main() -> int:
    wav = sys.argv[1]
    model_name = sys.argv[2] if len(sys.argv) > 2 else "medium"
    language = sys.argv[3] if len(sys.argv) > 3 else ""
    started = time.time()
    from faster_whisper import WhisperModel

    model = WhisperModel(
        model_name,
        device="cpu",
        compute_type="int8",
        download_root=os.path.join(os.path.expanduser("~/.dshai/audio-tools"), "demucs-whisper", "models", "whisper"),
    )
    segments, info = model.transcribe(
        wav,
        language=language or None,
        vad_filter=True,
        beam_size=5,
    )
    rows = []
    for seg in segments:
        text = str(seg.text or "").strip()
        if text:
            rows.append({"from": round(float(seg.start), 2), "to": round(float(seg.end), 2), "text": text})
    print(json.dumps({
        "segments": rows,
        "text": " ".join(row["text"] for row in rows),
        "language": getattr(info, "language", None),
        "engine": f"faster-whisper-{model_name}",
        "elapsedMs": int((time.time() - started) * 1000),
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
