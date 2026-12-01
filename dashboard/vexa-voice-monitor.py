"""Dashboard for the local Vexa voice POC."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import subprocess
import json
import re

PAGE = Path(__file__).with_name("vexa-voice-monitor.html").read_bytes()

PROBE = r"""
import glob, json, os, re, tempfile, time, urllib.error, urllib.parse, urllib.request

preference_path = '/var/lib/vexa/state/teams-voice-stt.json'
whisper_url = 'http://vexa-voice-whisper:8000'
try:
    with open(preference_path) as source:
        preference = json.load(source).get('provider')
except (FileNotFoundError, ValueError, AttributeError):
    preference = None
provider = preference if preference in ('elevenlabs_realtime', 'whisper_local') else 'elevenlabs_realtime'

if command is not None and 'stt_provider' in command:
    provider = command['stt_provider']
    if provider == 'whisper_local':
        try:
            with urllib.request.urlopen(whisper_url + '/health', timeout=4):
                pass
        except (OSError, urllib.error.URLError):
            print(json.dumps({'status': 503, 'error': 'Whisper local est indisponible.'}))
            raise SystemExit
    with tempfile.NamedTemporaryFile(mode='w', dir=os.path.dirname(preference_path), delete=False) as target:
        temporary = target.name
        json.dump({'provider': provider, **({'url': whisper_url} if provider == 'whisper_local' else {})}, target)
    try:
        os.chmod(temporary, 0o644)
        os.replace(temporary, preference_path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
    print(json.dumps({'status': 200, 'stt_provider': provider}))
    raise SystemExit

with open('/run/vexa/key.env') as source:
    token = next(line.split('=', 1)[1].strip() for line in source if line.startswith('VEXA_BOT_API_KEY='))

def get(path):
    request = urllib.request.Request('http://localhost:8056' + path, headers={'X-API-Key': token})
    with urllib.request.urlopen(request, timeout=4) as response:
        return json.load(response)

def read_dialog(bot):
    meeting_id = bot.get('id')
    if not isinstance(meeting_id, int) or bot.get('status') != 'active':
        return None
    try:
        fd = os.open(f'/dev/shm/vexa-voice-dialog-{meeting_id}.json', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, 'rb') as source:
            dialog = json.loads(source.read(65536))
        if dialog['status'] == 'pending' and dialog['expiresAt'] <= time.time() * 1000:
            return {**dialog, 'status': 'expired', 'canConfirm': False, 'messages': []}
        return dialog
    except (OSError, ValueError, KeyError, TypeError):
        return None

bots = [row for row in get('/bots/status').get('running_bots', [])
        if row.get('platform') == 'teams' and (row.get('data') or {}).get('voice_agent_enabled')]
if command is not None:
    if not bots:
        print(json.dumps({'status': 409, 'error': 'Aucun bot vocal en réunion'}))
        raise SystemExit
    bot = max(bots, key=lambda row: row.get('id') or 0)
    if bot.get('status') != 'active':
        print(json.dumps({'status': 409, 'error': 'Le bot doit être admis dans Teams'}))
        raise SystemExit
    if 'dialog_id' in command:
        dialog = read_dialog(bot)
        if (not dialog or dialog['status'] != 'pending' or dialog['id'] != command['dialog_id']
                or dialog['revision'] != command['revision']):
            print(json.dumps({'status': 409, 'error': 'La demande a changé ou la conversation est terminée.'}))
            raise SystemExit
    native = urllib.parse.quote(str(bot['native_meeting_id']), safe='')
    request = urllib.request.Request(
        'http://localhost:8056/bots/teams/' + native + '/speak',
        method='POST', data=json.dumps(command).encode(),
        headers={'X-API-Key': token, 'Content-Type': 'application/json'},
    )
    try:
        with urllib.request.urlopen(request, timeout=5) as response:
            print(json.dumps({'status': response.status}))
    except urllib.error.HTTPError as error:
        detail = json.load(error).get('detail')
        print(json.dumps({'status': error.code, 'error': detail}))
    raise SystemExit
if not bots:
    print(json.dumps({'status': 'offline', 'events': [], 'segments': [], 'stt_provider': provider}))
    raise SystemExit
bot = max(bots, key=lambda row: row.get('id') or 0)
native = urllib.parse.quote(str(bot.get('native_meeting_id') or ''), safe='')
try:
    transcript = get('/transcripts/teams/' + native)
except urllib.error.HTTPError as error:
    if error.code != 404:
        raise
    transcript = {}
meeting_id = bot.get('id')
events = []
stt_mode = None
first_pcm_ms = None
if isinstance(meeting_id, int):
    logs = sorted(glob.glob(f'/var/lib/vexa-runtime/logs/mtg-{meeting_id}-*.log'), key=os.path.getmtime)
    for path in logs[-1:]:
        with open(path, 'rb') as log:
            log.seek(max(0, log.seek(0, 2) - 131072))
            for line in log.read().decode(errors='replace').splitlines():
                if line.endswith('[bot] Teams voice confirmation: requested'):
                    events.append('confirmation de la demande attendue')
                elif line.endswith('[bot] Teams voice confirmation: confirmed'):
                    events.append('demande confirmée')
                elif line.endswith('[bot] Teams voice confirmation: declined'):
                    events.append('demande annulée')
                elif line.endswith('[bot] Teams voice confirmation: expired'):
                    events.append('confirmation expirée')
                elif re.search(r'\[bot\] Teams hand raise: applied$', line):
                    events.append('main levée')
                elif re.search(r'\[bot\] Teams hand lower: applied$', line):
                    events.append('main baissée')
                elif line.endswith('[bot] Teams hand raise: shortcut'):
                    events.append('raccourci « Lever la main » envoyé')
                elif line.endswith('[bot] Teams hand lower: shortcut'):
                    events.append('raccourci « Baisser la main » envoyé')
                elif line.endswith('[bot] Teams voice turn answered in chat after timeout'):
                    events.append('réponse publiée dans le chat après 10 s')
                elif '[bot] Teams voice turn chat fallback failed:' in line:
                    events.append('impossible de publier la réponse dans le chat')
                elif re.search(r'\[bot\] Teams hand (raise|lower): unavailable$', line):
                    events.append('commande de la main indisponible')
                elif re.search(r'\[bot\] (voice turn failed|could not enable the meeting microphone|speech failed|\[tts\].*(failed|error|not configured))', line):
                    events.append('erreur pendant le tour vocal')
                elif '[bot] ElevenLabs STT: Scribe v2 Realtime connected' in line:
                    stt_mode = 'streaming'
                elif '[bot] ElevenLabs STT: realtime → batch:' in line:
                    stt_mode = 'fallback'
                elif line.endswith('[bot] Teams STT: Whisper local selected'):
                    stt_mode = 'whisper_waiting'
                elif line.endswith('[bot] Teams STT: Whisper local confirmed'):
                    stt_mode = 'whisper_local'
                elif match := re.search(r'\[tts\] first PCM received in (\d+) ms', line):
                    first_pcm_ms = int(match[1])
segments = transcript.get('segments') or []
print(json.dumps({
    'status': bot.get('status') or 'unknown',
    'events': events[-8:],
    'dialog': read_dialog(bot),
    'stt_mode': stt_mode,
    'stt_provider': provider,
    'first_pcm_ms': first_pcm_ms,
    'segments': [{'text': (row.get('text') or '')[:300], 'final': row.get('completed') is True}
                 for row in segments[-8:] if row.get('source') != 'chat'],
}, ensure_ascii=False))
"""


HOSTS = {"localhost:13012", "127.0.0.1:13012"}
USE_CASES = {"decisions", "actions", "recap"}
STT_PROVIDERS = {"elevenlabs_realtime", "whisper_local"}


def run_probe(command=None):
    return subprocess.run(
        ["docker", "exec", "-i", "vexa-voice", "/opt/venvs/meeting/bin/python", "-"],
        input=("command = " + repr(command) + "\n" + PROBE).encode(),
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=12, check=True,
    ).stdout


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        host = self.headers.get("Host")
        origin = self.headers.get("Origin")
        if (host not in HOSTS or origin != "http://" + host
                or self.headers.get_content_type() != "application/json"):
            self.reply(403, "application/json", b'{"error":"Origine refusee"}')
            return
        if self.path not in {"/speak", "/use-case", "/dialog", "/stt-provider"}:
            self.reply(404, "text/plain", b"Not found")
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 4096:
                raise ValueError
            body = json.loads(self.rfile.read(length))
            if self.path in {"/speak", "/dialog"}:
                text = body["text"]
                if not isinstance(text, str) or not 0 < len(text.strip()) <= 500:
                    raise ValueError
                command = {"text": text.strip()}
                if self.path == "/dialog":
                    dialog_id = body["dialog_id"]
                    revision = body["revision"]
                    if (not isinstance(dialog_id, str) or not re.fullmatch(r"[0-9a-f-]{36}", dialog_id)
                            or type(revision) is not int or not 0 <= revision <= 2**53 - 1):
                        raise ValueError
                    command.update(dialog_id=dialog_id, revision=revision)
            elif self.path == "/stt-provider":
                provider = body["provider"]
                if not isinstance(provider, str) or provider not in STT_PROVIDERS:
                    raise ValueError
                command = {"stt_provider": provider}
            else:
                use_case = body["use_case"]
                if not isinstance(use_case, str) or use_case not in USE_CASES:
                    raise ValueError
                command = {"use_case": use_case}
        except (ValueError, KeyError, TypeError):
            error = {"speak": "Saisis entre 1 et 500 caractères.",
                     "dialog": "Message ou conversation invalide.",
                     "stt-provider": "Moteur de transcription invalide.",
                     "use-case": "Ce cas d’usage est indisponible."}[self.path[1:]]
            self.reply(400, "application/json; charset=utf-8", json.dumps({"error": error}).encode())
            return
        try:
            result = json.loads(run_probe(command))
            self.reply(result["status"], "application/json; charset=utf-8", json.dumps(result).encode())
        except (OSError, subprocess.SubprocessError, ValueError, KeyError):
            self.reply(503, "application/json", b'{"error":"API Vexa indisponible"}')

    def do_GET(self):
        if self.headers.get("Host") not in HOSTS:
            self.reply(403, "text/plain", b"Forbidden")
            return
        if self.path == "/":
            self.reply(200, "text/html; charset=utf-8", PAGE)
        elif self.path == "/status":
            try:
                self.reply(200, "application/json; charset=utf-8", run_probe())
            except (OSError, subprocess.SubprocessError):
                self.reply(503, "application/json", b'{"error":"API Vexa indisponible"}')
        else:
            self.reply(404, "text/plain", b"Not found")

    def reply(self, status, content_type, body):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)


if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", 13012), Handler).serve_forever()
