"""Private BibleDesk continuous reader; one local CPU model per explicit session."""
import hashlib
import logging
import math
import os
from pathlib import Path
import sys
import wave

VOICES={"af_heart":"en-us","af_bella":"en-us","af_nicole":"en-us","am_michael":"en-us","bf_emma":"en-gb","bm_george":"en-gb"}
ASSETS={"kokoro-v1.0.int8.onnx":"ae315a79b623f244700e4afb9246c46a26066782e049ba174bf3ba433970ee9c","voices-v1.0.bin":"bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d"}
def asset(key,name):
    path=Path(os.environ[key])
    if not path.is_absolute() or path.is_symlink():
        raise ValueError("asset")
    path=path.resolve(strict=True)
    if path.parent!=Path(__file__).resolve().parent or path.name!=name or not path.is_file():
        raise ValueError("asset")
    with path.open("rb") as f:
        if hashlib.file_digest(f,"sha256").hexdigest()!=ASSETS[name]:
            raise ValueError("asset")
    return path
def reply(line):
    sys.stdout.buffer.write((line+"\n").encode("ascii"))
    sys.stdout.buffer.flush()
def run():
    if sys.prefix==sys.base_prefix:
        raise ValueError("venv")
    model=asset("PAGEMASTER_KOKORO_MODEL","kokoro-v1.0.int8.onnx")
    voices=asset("PAGEMASTER_KOKORO_VOICES","voices-v1.0.bin")
    root=Path(os.environ["BIBLEDESK_KOKORO_JOB_DIR"])
    if not root.is_absolute() or root.is_symlink() or not root.is_dir():
        raise ValueError("jobs")
    root=root.resolve(strict=True)
    count=int(os.environ["BIBLEDESK_KOKORO_JOBS"])
    voice=os.environ["PAGEMASTER_TTS_VOICE"]
    speed=float(os.environ["PAGEMASTER_TTS_SPEED"])
    if not 1<=count<=256 or voice not in VOICES or not math.isfinite(speed) or not 0.5<=speed<=2.0:
        raise ValueError("parameters")
    os.environ["ONNX_PROVIDER"]="CPUExecutionProvider"
    os.environ["LOG_LEVEL"]="CRITICAL"
    logging.disable(logging.CRITICAL)
    import numpy as np
    import onnxruntime as ort
    import espeakng_loader
    os.environ["PHONEMIZER_ESPEAK_LIBRARY"]=str(espeakng_loader.get_library_path())
    from kokoro_onnx import Kokoro
    options=ort.SessionOptions()
    options.intra_op_num_threads=4
    options.inter_op_num_threads=1
    options.log_severity_level=3
    session=ort.InferenceSession(str(model),sess_options=options,providers=["CPUExecutionProvider"])
    if session.get_providers()!=["CPUExecutionProvider"]:
        raise RuntimeError("provider")
    speech=Kokoro.from_session(session,str(voices))
    reply("READY 1")
    for idx in range(count):
        command=sys.stdin.buffer.readline(16)
        if not command:
            return
        if command!=f"{idx}\n".encode("ascii") and command!=f"{idx}\r\n".encode("ascii"):
            raise ValueError("sequence")
        inp=root/f"verse-{idx}.txt"
        out=root/f"verse-{idx}.wav"
        part=root/f"verse-{idx}.part"
        if inp.is_symlink() or not inp.is_file() or out.exists() or part.exists():
            raise ValueError("files")
        with inp.open("rb") as stream:
            data=stream.read(32769)
        if not data or len(data)>32768:
            raise ValueError("text")
        text=data.decode("utf8").strip()
        if not text:
            raise ValueError("empty")
        samples,rate=speech.create(text,voice=voice,speed=speed,lang=VOICES[voice])
        arr=np.asarray(samples)
        if rate!=24000 or arr.ndim!=1 or not 0<len(arr)<=24000*600 or not np.isfinite(arr).all():
            raise ValueError("PCM")
        pcm=np.rint(np.clip(arr,-1,1)*32767).astype("<i2")
        if not np.any(pcm):
            raise ValueError("silent")
        with part.open("xb") as raw:
            with wave.open(raw,"wb") as f:
                f.setnchannels(1); f.setsampwidth(2); f.setframerate(24000)
                f.writeframes(pcm.tobytes())
        os.replace(part,out)
        reply(f"OK {idx}")
if __name__=="__main__":
    try:
        run()
    except Exception:
        reply("ERROR")
        sys.exit(1)

