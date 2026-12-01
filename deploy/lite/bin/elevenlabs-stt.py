"""Private, OpenAI-compatible transcription endpoint for Vexa Lite."""
from contextlib import asynccontextmanager
import hmac
import os
import re

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
import httpx


SCRIBE_URL = "https://api.elevenlabs.io/v1/speech-to-text"
MAX_AUDIO_BYTES = 8 * 1024 * 1024


def format_transcript(result):
    text = result["text"]
    words = [
        {"word": item["text"], "start": item["start"], "end": item["end"]}
        for item in result.get("words", [])
        if item.get("type") == "word"
        and isinstance(item.get("start"), (int, float))
        and isinstance(item.get("end"), (int, float))
    ]
    duration = max((word["end"] for word in words), default=0)
    segments = (
        [{"start": words[0]["start"], "end": duration, "text": text, "words": words}]
        if words and text.strip() else []
    )
    return {"text": text, "language": result.get("language_code"),
            "language_probability": result.get("language_probability"),
            "duration": duration, "segments": segments}


@asynccontextmanager
async def lifespan(app):
    key = os.environ["ELEVENLABS_API_KEY"].strip()
    token = os.environ["VEXA_ELEVENLABS_STT_TOKEN"].strip()
    if not key or not token:
        raise RuntimeError("ElevenLabs STT requires an API key and a private endpoint token")
    app.state.key = key
    app.state.token = token
    async with httpx.AsyncClient(timeout=httpx.Timeout(25, connect=5)) as client:
        app.state.client = client
        yield


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


@app.get("/health")
async def health():
    return {"status": "ok"}


@app.post("/v1/audio/transcriptions")
async def transcribe(request: Request, file: UploadFile = File(...), language: str = Form("")):
    state = request.app.state
    authorization = request.headers.get("Authorization", "")
    if not hmac.compare_digest(authorization.encode(), f"Bearer {state.token}".encode()):
        raise HTTPException(401, "Invalid transcription endpoint token")
    audio = await file.read(MAX_AUDIO_BYTES + 1)
    if not audio or len(audio) > MAX_AUDIO_BYTES:
        raise HTTPException(413, "Audio must be nonempty and under 8 MiB")
    fields = {"model_id": "scribe_v2", "timestamps_granularity": "word", "tag_audio_events": "false"}
    if language:
        if not re.fullmatch(r"[a-z]{2,3}", language):
            raise HTTPException(422, "Expected a two- or three-letter language code")
        fields["language_code"] = language
    try:
        response = await state.client.post(
            SCRIBE_URL, headers={"xi-api-key": state.key}, data=fields,
            files={"file": (file.filename or "audio.wav", audio, file.content_type or "audio/wav")},
        )
    except httpx.TimeoutException as exc:
        raise HTTPException(504, "ElevenLabs transcription timed out") from exc
    except httpx.RequestError as exc:
        raise HTTPException(502, "ElevenLabs is unreachable") from exc
    if not response.is_success:
        code = response.status_code
        status = code if code in {400, 401, 402, 403, 413, 422, 429} else 502
        retry_after = response.headers.get("Retry-After")
        headers = {"Retry-After": retry_after} if status == 429 and retry_after else None
        raise HTTPException(status, f"ElevenLabs transcription returned HTTP {code}", headers=headers)
    try:
        return format_transcript(response.json())
    except (ValueError, KeyError, TypeError, AttributeError) as exc:
        raise HTTPException(502, "ElevenLabs returned an invalid transcription") from exc
