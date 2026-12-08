#!/usr/bin/env python3
"""音频证据：librosa 测量（速度/调性/响度/频段/起音/结构）+ 内容类型判断。

用法：python audio_evidence.py <wav>
输出（stdout 一行 JSON）：{duration, loudness, bpm, key, chroma, structure, kind, confidence, measurements}
所有数值都是"测量"，kind 是"推断"（kindInferred: true）。
"""
import json
import sys

import librosa
import numpy as np

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

# Krumhansl-Schmuckler 调性模板
MAJOR = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
MINOR = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17])
NOTES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]


def key_of(chroma):
    best = (None, -2.0)
    for mode, profile in (("major", MAJOR), ("minor", MINOR)):
        for shift in range(12):
            corr = float(np.corrcoef(np.roll(profile, shift), chroma)[0, 1])
            if corr > best[1]:
                best = (f"{NOTES[shift]} {mode}", corr)
    return {"name": best[0], "correlation": round(best[1], 3)}


def main() -> int:
    wav = sys.argv[1]
    y, sr = librosa.load(wav, sr=16000, mono=True)
    duration = len(y) / sr
    if duration < 0.5:
        print(json.dumps({"error": "音频太短"}))
        return 0

    rms = librosa.feature.rms(y=y, frame_length=1024, hop_length=256)[0]
    db = 20 * np.log10(np.maximum(rms, 1e-6))
    rms_db = float(np.mean(db))
    noise = float(np.percentile(db, 10))
    speech_thr = max(noise + 12, rms_db - 6)
    silence_ratio = float(np.mean(db < speech_thr))
    zcr = float(np.mean(librosa.feature.zero_crossing_rate(y)[0]))
    centroid = float(np.mean(librosa.feature.spectral_centroid(y=y, sr=sr)[0]))

    # 谐波/打击分离比例：音乐通常两者都高，纯语音谐波占优
    harmonic, percussive = librosa.effects.hpss(y)
    denom = float(np.sum(y ** 2)) or 1e-9
    harmonic_ratio = float(np.sum(harmonic ** 2) / denom)
    percussive_ratio = float(np.sum(percussive ** 2) / denom)

    # 速度与拍点
    onset_env = librosa.onset.onset_strength(y=y, sr=sr)
    tempo, beats = librosa.beat.beat_track(onset_envelope=onset_env, sr=sr, trim=False)
    bpm = float(np.atleast_1d(tempo)[0])
    beat_count = int(len(beats))
    # 节拍强度：拍点均匀度（间隔变异系数越小越像音乐节拍）
    beat_regular = 0.0
    if beat_count >= 4:
        gaps = np.diff(librosa.frames_to_time(beats, sr=sr))
        beat_regular = float(1.0 - min(1.0, np.std(gaps) / (np.mean(gaps) + 1e-9)))

    # 调性
    chroma = librosa.feature.chroma_cqt(y=y, sr=sr)
    chroma_mean = np.mean(chroma, axis=1)
    key = key_of(chroma_mean)
    chroma_entropy = float(-np.sum((chroma_mean / (chroma_mean.sum() + 1e-9)) * np.log2(chroma_mean / (chroma_mean.sum() + 1e-9) + 1e-9)))

    # 结构：按拍点聚类成 4–8 段
    structure = []
    try:
        n_segments = 6 if duration > 60 else 4
        bounds = librosa.segment.agglomerative(chroma, n_segments)
        times = librosa.frames_to_time(bounds, sr=sr)
        times = [0.0] + [float(t) for t in times if 1.0 < t < duration - 1.0]
        if len(times) < 2:
            times = [0.0]
        times = sorted(set(times))
        edges = times + [duration]
        for i in range(len(edges) - 1):
            structure.append({"from": round(edges[i], 1), "to": round(edges[i + 1], 1)})
    except Exception:
        structure = []

    # 内容类型（推断，不是测量）
    music_score = 0.0
    speech_score = 0.0
    if key["correlation"] > 0.7:
        music_score += 2
    if bpm >= 60 and beat_regular > 0.5:
        music_score += 1.5
    if percussive_ratio > 0.05 and harmonic_ratio > 0.3:
        music_score += 1
    if silence_ratio > 0.2:
        speech_score += 1
    if chroma_entropy > 3.2:
        speech_score += 1
    if silence_ratio > 0.35 and zcr < 0.12:
        speech_score += 1
    kind = "mixed"
    if music_score - speech_score >= 1.5:
        kind = "music"
    elif speech_score - music_score >= 1.5:
        kind = "speech"

    print(json.dumps({
        "duration": round(duration, 2),
        "loudness": {"rmsDb": round(rms_db, 1), "noiseDb": round(noise, 1), "silenceRatio": round(silence_ratio, 3)},
        "bpm": round(bpm, 1),
        "beatRegularity": round(beat_regular, 3),
        "beatCount": beat_count,
        "key": key,
        "chromaEntropy": round(chroma_entropy, 3),
        "spectralCentroid": round(centroid, 0),
        "zcr": round(zcr, 4),
        "harmonicRatio": round(harmonic_ratio, 3),
        "percussiveRatio": round(percussive_ratio, 3),
        "structure": structure,
        "kind": kind,
        "kindInferred": True,
        "musicScore": round(music_score, 2),
        "speechScore": round(speech_score, 2),
        "engine": "librosa",
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
