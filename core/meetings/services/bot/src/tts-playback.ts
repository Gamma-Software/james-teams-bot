/**
 * TTS playback adapter (2b) — the OS-level half of the SPEAK path.  // L4 (O6/VM).
 *
 * The browser half (unmute the meeting-UI mic) lives in capture-bridge.ts's SpeakController; this
 * is the audio half: synthesize `text` via the Vexa TTS service and play the returned PCM through
 * the container's PulseAudio `tts_sink` (→ `virtual_mic`, which Chromium captures as its mic). The
 * `tts_sink → virtual_mic` graph is created by entrypoint.sh; here we only unmute it during
 * playback, stream PCM to `paplay`, and re-mute after.
 *
 * Ported (focused: the streaming-PCM path only — no ffmpeg) from the production bot
 *   services/vexa-bot/core/src/services/tts-playback.ts (synthesizeViaTtsService + (un)mute).
 * acts.v1 `speak` already carries {text, voice} — no contract change. Config is infrastructure
 * (the TTS service URL/token), read from env like production (TTS_SERVICE_URL / TTS_API_TOKEN),
 * NOT the sealed invocation.v1. Gated by the SpeakController on inv.voiceAgentEnabled.
 *
 * Node-only (child_process + http/https) — no DOM, no workspace imports → gate:isolation-clean.
 */
import { spawn, execSync, type ChildProcess } from 'node:child_process';
import https from 'node:https';
import http from 'node:http';

const PAPLAY_ARGS = ['--raw', '--format=s16le', '--rate=24000', '--channels=1', '--device=tts_sink'];
const elevenAgent = new https.Agent({keepAlive: true, maxSockets: 1});

function setTtsMute(muted: boolean, log: (m: string) => void): void {
  const v = muted ? '1' : '0';
  try {
    execSync(`pactl set-sink-mute tts_sink ${v}`, { stdio: 'pipe' });
    execSync(`pactl set-source-mute virtual_mic ${v}`, { stdio: 'pipe' });
  } catch (err) {
    log(`[tts] pactl ${muted ? 'mute' : 'unmute'} failed: ${(err as Error).message}`);
  }
}

export interface TtsPlayback {
  /** Synthesize `text` (voice optional) and play it into the meeting via tts_sink. Resolves when
   *  playback finishes. Best-effort: a synthesis/playback failure logs + resolves (never throws out
   *  — the voice handler must not break the orchestrator). */
  speak(text: string, voice?: string): Promise<void>;
  /** Interrupt any in-flight playback (barge-in) + re-mute. */
  stop(): void;
}

/** Build a TtsPlayback that streams the TTS service's PCM straight to paplay. */
export function createTtsPlayback(log: (m: string) => void = () => { /* */ }): TtsPlayback {
  let proc: ChildProcess | null = null;

  const stop = (): void => {
    if (proc) {
      try { proc.stdin?.destroy(); proc.kill('SIGKILL'); } catch { /* */ }
      proc = null;
    }
    setTtsMute(true, log);
  };

  const speak = async (text: string, voice = 'auto'): Promise<void> => {
    const elevenKey = process.env.ELEVENLABS_API_KEY?.trim();
    const elevenVoice = process.env.ELEVENLABS_VOICE_ID?.trim();
    const base = process.env.TTS_SERVICE_URL?.trim();
    if (elevenKey && !elevenVoice) { log('[tts] ELEVENLABS_VOICE_ID is missing'); return; }
    if (!elevenKey && !base) { log('[tts] No speech synthesis backend configured'); return; }
    let url: URL;
    try {
      url = elevenKey && elevenVoice
        ? new URL(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(elevenVoice)}/stream?output_format=pcm_16000`)
        : new URL(`${base!.replace(/\/$/, '')}/v1/audio/speech`);
    } catch { log('[tts] Invalid speech synthesis URL'); return; }
    const postData = JSON.stringify(elevenKey
      ? { text, model_id: 'eleven_flash_v2_5' }
      : { model: 'tts-1', input: text, voice, response_format: 'pcm' });
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(postData)),
    };
    const token = process.env.TTS_API_TOKEN?.trim();
    if (elevenKey) headers['xi-api-key'] = elevenKey;
    else if (token) headers['X-API-Key'] = token;
    const playbackArgs = elevenKey
      ? [...PAPLAY_ARGS.map((arg) => arg === '--rate=24000' ? '--rate=16000' : arg), '--latency-msec=80']
      : PAPLAY_ARGS;

    await new Promise<void>((resolve) => {
      const started = Date.now();
      const req = (url.protocol === 'https:' ? https : http).request({
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname + url.search,
        method: 'POST',
        headers,
        agent: elevenKey ? elevenAgent : undefined,
      }, (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          log(`[tts] synthesis failed (HTTP ${res.statusCode})`);
          resolve();
          return;
        }
        setTtsMute(false, log);                       // open the mic only during playback
        const p = spawn('paplay', playbackArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
        proc = p;
        p.stderr?.on('data', (d: Buffer) => log(`[tts] paplay: ${d.toString().trim()}`));
        const done = () => { if (proc === p) proc = null; setTtsMute(true, log); resolve(); };
        p.on('exit', done);
        p.on('error', (e) => { log(`[tts] paplay error: ${String(e)}`); done(); });
        res.on('error', () => p.kill());
        p.stdin?.on('error', () => p.kill());
        res.once('data', () => log(`[tts] first PCM received in ${Date.now() - started} ms`));
        res.pipe(p.stdin!);                           // stream PCM straight to the mic sink
      });
      req.on('error', (e) => { log(`[tts] request error: ${String(e)}`); resolve(); });
      req.setTimeout(20_000, () => req.destroy(new Error('Synthesis timed out')));
      req.write(postData); req.end();
    });
  };

  return { speak, stop };
}
