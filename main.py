"""Web server: serves the pages and the analysis endpoint."""
import json
import logging
import os
import threading
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path

from dotenv import dotenv_values
from fastapi import FastAPI
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from .analysis import AnalysisError, analyze_video, extract_video_id

ROOT = Path(__file__).resolve().parent.parent
FRONTEND = ROOT / 'frontend'
CACHE_DIR = ROOT / 'cache'
CACHE_VERSION = 2  # raise this when the shape of a result changes
CACHE_MAX_AGE = timedelta(days=30)  # YouTube's API terms limit how long its data may be stored

log = logging.getLogger('uvicorn.error')
app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)

# One lock per video, so simultaneous requests for it only call YouTube once.
video_locks = defaultdict(threading.Lock)


def get_api_key():
    """Read .env on each use, so a new key works without a restart."""
    key = dotenv_values(ROOT / '.env', encoding='utf-8-sig').get('YOUTUBE_API_KEY')
    key = (key or os.environ.get('YOUTUBE_API_KEY') or '').strip()
    if not key or key == 'your_key_here':
        raise AnalysisError('no_key', "This site has no YouTube API key yet. "
                            "Add one to the .env file on the server.", 500)
    return key


def read_cache(video_id):
    try:
        result = json.loads((CACHE_DIR / f'{video_id}.json').read_text(encoding='utf-8'))
        age = datetime.now(timezone.utc) - datetime.fromisoformat(result['analyzed_at'])
    except (OSError, ValueError, KeyError, TypeError):
        return None
    return result if age < CACHE_MAX_AGE and result.get('version') == CACHE_VERSION else None


def write_cache(video_id, result):
    try:
        CACHE_DIR.mkdir(exist_ok=True)
        temp = CACHE_DIR / f'{video_id}.tmp'
        temp.write_text(json.dumps(result, ensure_ascii=False), encoding='utf-8')
        os.replace(temp, CACHE_DIR / f'{video_id}.json')
    except OSError as e:
        log.warning('Could not cache %s: %s', video_id, e)


@app.middleware('http')
async def security_headers(request, call_next):
    response = await call_next(request)
    response.headers['Content-Security-Policy'] = (
        "default-src 'self'; img-src 'self' https://i.ytimg.com; "
        "base-uri 'none'; form-action 'self'; frame-ancestors 'none'")
    response.headers['X-Content-Type-Options'] = 'nosniff'
    response.headers.setdefault('Cache-Control', 'no-cache')
    return response


@app.exception_handler(AnalysisError)
async def analysis_error(request, error):
    return JSONResponse({'code': error.code, 'message': error.message}, status_code=error.status)


@app.get('/api/analyze')
def analyze(url: str = ''):
    video_id = extract_video_id(url)
    if not video_id:
        raise AnalysisError('bad_link', "That doesn't look like a YouTube video link. "
                            "Try one like youtube.com/watch?v=... or youtu.be/...", 400)

    with video_locks[video_id]:
        result = read_cache(video_id)
        if result is None:
            result = analyze_video(video_id, get_api_key())
            result['version'] = CACHE_VERSION
            result['analyzed_at'] = datetime.now(timezone.utc).isoformat()
            write_cache(video_id, result)
    return result


@app.get('/')
def home():
    return FileResponse(FRONTEND / 'index.html')


@app.get('/results')
def results():
    return FileResponse(FRONTEND / 'results.html')


app.mount('/static', StaticFiles(directory=FRONTEND), name='static')
