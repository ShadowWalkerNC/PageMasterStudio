"""Local offline Kokoro-82M ONNX narration runner for PageMaster Studio.

Reads strictly from environment variables (never shell interpolation of user text).
Zero network calls at runtime; requires verified local ONNX model and voices-v1.0.bin.
Exposes strictly the three owner-approved English voices: Heart, Sarah, and Michael.
Uses exact model phoneme timings ONLY when the ONNX model emits duration outputs AND
every strict conservative alignment check passes; otherwise reports mode="unavailable"
without guessing or interpolating word timestamps.
"""
import hashlib
import json
import math
import os
import re
import sys
import tempfile
import wave

APPROVED_VOICES = [
    ("af_heart", "en-US", "Female", "Kokoro · Heart (Warm Female)"),
    ("af_sarah", "en-US", "Female", "Kokoro · Sarah (Clear Female)"),
    ("am_michael", "en-US", "Male", "Kokoro · Michael (Warm Male)"),
]
APPROVED_VOICE_IDS = {v[0] for v in APPROVED_VOICES}
DEFAULT_VOICE_ID = "af_heart"


class AlignmentUnavailable(ValueError):
    """Raised when conservative exact word alignment cannot be proven."""


def align_exact_words(text: str, timings, tokenizer, duration: float) -> list[dict]:
    """Conservative English-only exact phoneme-to-word alignment.

    Ported verbatim from the verified Dec 27 word-timing pilot. Never guesses splits,
    never interpolates durations, and never claims phonics certification.
    """
    if not text or not math.isfinite(duration) or duration <= 0:
        raise AlignmentUnavailable("invalid text or audio length")
    if not timings:
        raise AlignmentUnavailable("model did not emit phoneme durations")

    # Simple English words, single spaces, optional sentence punctuation, internal apostrophes.
    # Rejects digits, hyphens, acronyms, markup, line breaks, and double spacing.
    word_re = r"[A-Za-z]+(?:'[A-Za-z]+)?[.,!?]?"
    if re.fullmatch(word_re + r"(?: " + word_re + r")*", text) is None:
        raise AlignmentUnavailable("unsupported source spelling or spacing")
    matches = list(re.finditer(word_re, text))
    if any(
        m.group().rstrip(".,!?").isupper() and len(m.group().rstrip(".,!?")) > 1
        for m in matches
    ):
        raise AlignmentUnavailable("acronym unsupported")

    import phonemizer
    from phonemizer.separator import Separator

    parts = (
        phonemizer.phonemize(
            text,
            "en-us",
            preserve_punctuation=True,
            with_stress=True,
            separator=Separator(phone="", word="|", syllable=""),
            strip=True,
        ).split("|")
    )
    if len(parts) != len(matches):
        raise AlignmentUnavailable("context G2P word count changed; do not guess")
    if not all(parts) or any(tokenizer.known(p) != p for p in parts):
        raise AlignmentUnavailable("phoneme lost or unsupported")

    # Second independent per-word check rejects contextual merging/reductions.
    if any(tokenizer.phonemize(m.group()) != p for m, p in zip(matches, parts)):
        raise AlignmentUnavailable("context phonemes differ from per-word verification")

    seq = " ".join(parts)

    def _get(item, key):
        if isinstance(item, dict):
            return item[key]
        return getattr(item, key)

    if tokenizer.phonemize(text) != seq or "".join(_get(t, "phoneme") for t in timings) != seq:
        raise AlignmentUnavailable("exact model timing phonemes do not match source")

    prev = 0.0
    for t in timings:
        s, e = _get(t, "start"), _get(t, "end")
        if not all(math.isfinite(v) for v in (s, e)) or not 0.0 <= prev <= s <= e <= duration + 1e-5:
            raise AlignmentUnavailable("invalid model timing sequence")
        prev = e

    at = 0
    out: list[dict] = []
    for idx, (m, p) in enumerate(zip(matches, parts)):
        n = len(p.rstrip(".,!?"))
        source = m.group().rstrip(".,!?")
        if n <= 0 or len(source) <= 0:
            raise AlignmentUnavailable("empty spoken word")
        s_sec = _get(timings[at], "start")
        e_sec = _get(timings[at + n - 1], "end")
        if e_sec <= s_sec:
            raise AlignmentUnavailable("empty spoken word duration")
        s_ms = int(round(s_sec * 1000.0))
        e_ms = int(round(e_sec * 1000.0))
        if e_ms <= s_ms:
            raise AlignmentUnavailable("sub-millisecond word span")
        out.append(
            {
                "i": idx,
                "word": source,
                "sourceStart": m.start(),
                "sourceEnd": m.start() + len(source),
                "s": s_ms,
                "e": e_ms,
            }
        )
        at += len(p) + 1
    return out


MAX_SEGMENTS = 96
MAX_PCM_FRAMES = (15 * 1024 * 1024 - 44) // 2


def source_segments(text: str) -> list[tuple[int, int, str]]:
    """Split only at existing sentence punctuation/paragraph boundaries; preserve source spans."""
    boundaries = [0]
    for boundary in re.finditer(r"(?<=[.!?])(?=\s)|\n\s*\n", text):
        boundaries.append(boundary.end())
    boundaries.append(len(text))
    out = []
    for start, end in zip(boundaries, boundaries[1:]):
        while start < end and text[start].isspace():
            start += 1
        while end > start and text[end - 1].isspace():
            end -= 1
        if start < end:
            out.append((start, end, text[start:end]))
    return out if 1 < len(out) <= MAX_SEGMENTS else []


def synthesize_measured_segments(text: str, synthesize, np):
    """Render each exact source phrase separately, concatenate actual PCM, measure frame boundaries."""
    parts = source_segments(text)
    if not parts:
        return None
    arrays = []
    cues = []
    cursor = 0
    for start, end, segment in parts:
        samples, sample_rate, _ = synthesize(segment)
        arr = np.asarray(samples, dtype=np.float32)
        if sample_rate != 24000 or arr.ndim != 1 or arr.size == 0 or not bool(np.all(np.isfinite(arr))):
            raise ValueError("Invalid local Kokoro segment PCM.")
        if not bool(np.any(np.abs(arr) > 1e-8)):
            raise ValueError("Kokoro returned silent segment.")
        following = cursor + int(arr.size)
        if following > MAX_PCM_FRAMES:
            raise ValueError("Measured segments exceed narration file size limit.")
        cues.append({
            "i": len(cues),
            "sourceStart": len(text[:start].encode("utf-8")),
            "sourceEnd": len(text[:end].encode("utf-8")),
            "text": segment,
            "startSample": cursor,
            "endSample": following,
        })
        arrays.append(arr)
        cursor = following
    return np.concatenate(arrays), cues


def _write_atomic(out_file: str, writer) -> None:
    out_dir = os.path.dirname(os.path.abspath(out_file)) or "."
    os.makedirs(out_dir, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".pm-kokoro-", suffix=".tmp", dir=out_dir)
    os.close(fd)
    try:
        writer(tmp_path)
        os.replace(tmp_path, out_file)
    except Exception:
        try:
            os.remove(tmp_path)
        except OSError:
            pass
        raise


def _write_pcm16_mono(path: str, samples, sample_rate: int) -> None:
    """Encode strictly bounded format, preserving exact sample count for timing checks."""
    import numpy as np

    arr = np.asarray(samples, dtype=np.float32)
    if sample_rate != 24000 or arr.ndim != 1 or not arr.size or not np.isfinite(arr).all():
        raise ValueError("Invalid local Kokoro PCM format.")
    pcm = np.rint(np.clip(arr, -1.0, 1.0) * 32767.0).astype("<i2")
    with wave.open(path, "wb") as output:
        output.setnchannels(1)
        output.setsampwidth(2)
        output.setframerate(sample_rate)
        output.writeframes(pcm.tobytes())


def main() -> int:
    model_path = os.environ.get("PAGEMASTER_KOKORO_MODEL", "").strip()
    voices_path = os.environ.get("PAGEMASTER_KOKORO_VOICES", "").strip()
    if not model_path or not os.path.isfile(model_path):
        print("Kokoro model file not found.", file=sys.stderr)
        return 2
    if not voices_path or not os.path.isfile(voices_path):
        print("Kokoro voices file not found.", file=sys.stderr)
        return 2

    if len(sys.argv) == 2 and sys.argv[1] == "--list-voices":
        import numpy as np

        data = np.load(voices_path)
        try:
            available = set(data.files)
        finally:
            data.close()
        out = [
            {
                "name": f"kokoro:{vid}",
                "culture": culture,
                "gender": gender,
                "engine": "kokoro-local",
                "label": label,
            }
            for (vid, culture, gender, label) in APPROVED_VOICES
            if vid in available
        ]
        if not out:
            print("None of the approved Kokoro voices (Heart, Sarah, Michael) were found.", file=sys.stderr)
            return 2
        sys.stdout.write(json.dumps(out) + "\n")
        return 0

    text_file = os.environ.get("PAGEMASTER_TTS_TEXT_FILE", "").strip()
    out_file = os.environ.get("PAGEMASTER_TTS_OUT_FILE", "").strip()
    timings_file = os.environ.get("PAGEMASTER_TTS_TIMINGS_FILE", "").strip()
    voice = os.environ.get("PAGEMASTER_TTS_VOICE", "").strip() or DEFAULT_VOICE_ID
    raw_speed = os.environ.get("PAGEMASTER_TTS_SPEED", "1.0").strip()

    if voice not in APPROVED_VOICE_IDS:
        print(f"Unsupported Kokoro voice: {voice}", file=sys.stderr)
        return 2
    if not text_file or not os.path.isfile(text_file):
        print("Narration text file missing.", file=sys.stderr)
        return 2
    if not out_file:
        print("Narration output path missing.", file=sys.stderr)
        return 2
    try:
        speed = float(raw_speed)
    except ValueError:
        speed = 1.0
    speed = max(0.5, min(2.0, speed))

    with open(text_file, "r", encoding="utf-8") as f:
        text = f.read().strip()
    if not text:
        print("Narration text is empty.", file=sys.stderr)
        return 2

    # A verified CPU-only runtime must never use an inherited alternate provider.
    os.environ["ONNX_PROVIDER"] = "CPUExecutionProvider"
    import numpy as np
    from kokoro_onnx import Kokoro

    kokoro = Kokoro(model_path, voices_path)
    def synthesize(segment):
        return kokoro.create_timed(segment, voice=voice, speed=speed, lang="en-us")

    measured = None
    if os.environ.get("PAGEMASTER_TTS_SEGMENT_MODE") == "1" and timings_file:
        measured = synthesize_measured_segments(text, synthesize, np)
    if measured is not None:
        samples, _ = measured
        sample_rate = 24000
        spoken = []
    else:
        samples, sample_rate, spoken = synthesize(text)
    arr = np.asarray(samples, dtype=np.float32)
    if arr.size == 0 or not bool(np.all(np.isfinite(arr))):
        print("Kokoro returned empty or non-finite audio samples.", file=sys.stderr)
        return 3
    if float(np.sqrt(np.mean(arr * arr))) <= 0.0:
        print("Kokoro returned silent audio.", file=sys.stderr)
        return 3

    sr = int(sample_rate)
    duration_s = float(len(arr)) / float(sr)
    duration_ms = int(round(duration_s * 1000.0))
    _write_atomic(
        out_file,
        lambda p: _write_pcm16_mono(p, arr, sr),
    )

    if timings_file:
        if measured is not None:
            with open(out_file, "rb") as af:
                audio_sha256 = hashlib.sha256(af.read()).hexdigest()
            payload = {
                "version": 1,
                "mode": "measured-segments",
                "durationMs": duration_ms,
                "sampleRate": sr,
                "voice": voice,
                "textSha256": hashlib.sha256(text.encode("utf-8")).hexdigest(),
                "audioSha256": audio_sha256,
                "timingSource": "separate local Kokoro phrases concatenated at measured PCM frame boundaries",
                "segments": measured[1],
            }
            encoded = json.dumps(payload, separators=(",", ":"), ensure_ascii=False)
            # Gate oversized metadata, keep actual audio playable without timing.
            if len(encoded.encode("utf-8")) > 64 * 1024:
                encoded = json.dumps({"version": 1, "mode": "unavailable", "reason": "timing metadata limit"})
            _write_atomic(timings_file, lambda p: open(p, "w", encoding="utf-8").write(encoded))
            return 0
        try:
            cues = align_exact_words(text, spoken, kokoro.tokenizer, duration_s)
            with open(out_file, "rb") as af:
                audio_sha256 = hashlib.sha256(af.read()).hexdigest()
            text_sha256 = hashlib.sha256(text.encode("utf-8")).hexdigest()
            payload = {
                "version": 1,
                "mode": "exact",
                "durationMs": duration_ms,
                "sampleRate": sr,
                "voice": voice,
                "textSha256": text_sha256,
                "audioSha256": audio_sha256,
                "timingSource": "exact Kokoro ONNX phoneme durations, grouped only after strict contextual + per-token equality",
                "cues": cues,
            }
        except AlignmentUnavailable as exc:
            payload = {
                "version": 1,
                "mode": "unavailable",
                "reason": str(exc),
            }
        _write_atomic(
            timings_file,
            lambda p: open(p, "w", encoding="utf-8").write(
                json.dumps(payload, separators=(",", ":"))
            ),
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
