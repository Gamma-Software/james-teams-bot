import { randomUUID } from 'node:crypto';
import type WebSocket from 'ws';
import type { BotPipeline } from './pipeline.js';
import type { TranscriptSink } from './ports.js';

const SAMPLE_RATE = 16_000;
const FALLBACK_BUFFER_MS = 15_000;
const SILENCE_SECONDS = 0.5;
const MAX_SEND_BUFFER = 128 * 1024;

type AudioFrame = { pcm: Float32Array; at: number; audible: boolean };
type RealtimeMessage = {
  message_type?: string;
  text?: string;
  language_code?: string;
  words?: {type?: string; start?: number; end?: number}[];
};

interface RealtimeOptions {
  connect(url: URL): WebSocket;
  language(): string | undefined;
  fallback(): BotPipeline;
  settled(): void;
  log(message: string): void;
}

function audioChunk(pcm: Float32Array, commit = false): string {
  const bytes = Buffer.allocUnsafe(pcm.length * 2);
  for (let i = 0; i < pcm.length; i++) {
    const sample = Math.max(-1, Math.min(1, pcm[i]));
    bytes.writeInt16LE(sample * (sample < 0 ? 32768 : 32767), i * 2);
  }
  return JSON.stringify({message_type: 'input_audio_chunk', audio_base_64: bytes.toString('base64'),
    sample_rate: SAMPLE_RATE, commit});
}

/** One live mixed stream per Teams bot. The existing named batch lane takes over on failure. */
export function createElevenLabsRealtimePipeline(sink: TranscriptSink, options: RealtimeOptions): BotPipeline {
  const sessionId = randomUUID();
  const frames: AudioFrame[] = [];
  const hints = new Map<string, {start: number; end?: number}>();
  let fallback: BotPipeline | undefined;
  let socket: WebSocket | undefined;
  let handshake: ReturnType<typeof setTimeout> | undefined;
  let finish: (() => void) | undefined;
  let ready = false;
  let stopping = false;
  let stopped = false;
  let language: string | undefined;
  let anchor: number | undefined;
  let committedThrough = 0;
  let lastSpeechEnd = 0;
  let audioEnd = 0;
  let partial = '';
  let sequence = 0;
  const segmentId = () => `elevenlabs:${sessionId}:${sequence}`;

  function retractPartial(): void {
    if (partial) void sink.retract?.([segmentId()]).catch(() => options.log('realtime draft retraction failed'));
    partial = '';
  }

  function useFallback(reason: string): void {
    if (fallback || stopped) return;
    clearTimeout(handshake);
    const lane = options.fallback();
    fallback = lane;
    socket?.close();
    retractPartial();
    options.log(`realtime → batch: ${reason}`);
    void lane.start().catch(() => options.log('batch fallback could not start'));
    for (const [name, hint] of hints) {
      lane.recordHint(name, hint.start);
      if (hint.end !== undefined) lane.recordHint(name, hint.end, true);
    }
    for (const frame of frames) {
      if (frame.audible && frame.at >= committedThrough) lane.feedMixedAudio(frame.pcm, frame.at);
    }
    frames.length = 0;
    finish?.();
  }

  function send(frame: AudioFrame): void {
    if (!socket || socket.readyState !== 1) return;
    if (socket.bufferedAmount > MAX_SEND_BUFFER) {
      useFallback('WebSocket audio backlog');
      return;
    }
    anchor ??= frame.at;
    socket.send(audioChunk(frame.pcm), (error) => { if (error && !stopping) useFallback('audio send failed'); });
  }

  function onMessage(raw: WebSocket.RawData): void {
    if (fallback || stopped) return;
    let message: RealtimeMessage;
    try { message = JSON.parse(raw.toString()); } catch { useFallback('invalid response'); return; }
    const type = message?.message_type;
    if (type === 'session_started') {
      clearTimeout(handshake);
      ready = true;
      options.log('Scribe v2 Realtime connected');
      for (const frame of frames) send(frame);
      return;
    }
    if (typeof type === 'string' && /^(?:.*_error|error|auth_error|quota_exceeded|rate_limited|session_time_limit_exceeded|input_error|insufficient_audio_activity|queue_overflow|commit_throttled|terms_not_accepted)$/.test(type)) {
      useFallback(type.replace(/[^a-z_]/g, '').slice(0, 60));
      return;
    }
    const completed = type === 'committed_transcript_with_timestamps';
    if (!completed && type !== 'partial_transcript') return;
    options.settled();
    const utterance = typeof message.text === 'string' ? message.text.trim() : '';
    if (!utterance) {
      retractPartial();
      if (completed) finish?.();
      return;
    }
    if (!completed && partial === utterance) return;
    const words = Array.isArray(message.words) ? message.words.filter((word) => word?.type === 'word'
      && Number.isFinite(word.start) && Number.isFinite(word.end)) : [];
    const first = words[0]?.start;
    const last = words.at(-1)?.end;
    const start = Math.max(committedThrough, first === undefined ? (anchor ?? audioEnd) : (anchor ?? 0) + first * 1000);
    const end = Math.max(start, last === undefined ? lastSpeechEnd : (anchor ?? 0) + last * 1000);
    const speakers = [...hints.entries()].filter(([, hint]) => hint.start <= end && (hint.end ?? audioEnd) >= start);
    const name = speakers.length === 1 ? speakers[0][0] : undefined;
    void sink.publish({
      segment_id: segmentId(), text: utterance, speaker: name ?? 'Intervenant', completed,
      start: start / 1000, end: end / 1000, source: name ? 'merged' : 'provisional-cluster-id',
      language: typeof message.language_code === 'string' ? message.language_code : language,
      absolute_start_time: new Date(start).toISOString(), absolute_end_time: new Date(end).toISOString(),
    }).catch(() => options.log('realtime transcript publication failed'));
    if (!completed) {
      partial = utterance;
      return;
    }
    committedThrough = end;
    sequence++;
    partial = '';
    finish?.();
  }

  function start(): void {
    language = options.language();
    const url = new URL('wss://api.elevenlabs.io/v1/speech-to-text/realtime');
    url.search = new URLSearchParams({model_id: 'scribe_v2_realtime', audio_format: 'pcm_16000',
      commit_strategy: 'vad', vad_silence_threshold_secs: String(SILENCE_SECONDS), include_timestamps: 'true'}).toString();
    if (language) url.searchParams.set('language_code', language);
    try {
      socket = options.connect(url);
      socket.on('message', onMessage);
      socket.on('error', () => { if (!stopping) useFallback('WebSocket error'); });
      socket.on('close', (code) => {
        if (!stopping) useFallback(`WebSocket closed (${code})`);
        finish?.();
      });
      handshake = setTimeout(() => useFallback('session startup timed out'), 4_000);
      handshake.unref?.();
    } catch {
      useFallback('WebSocket unavailable');
    }
  }

  return {
    async start() { /* connect on the first frame */ },
    feedAudio() { /* Teams uses the mixed capture */ },
    feedMixedAudio(pcm, at) {
      if (stopping || stopped) return;
      const audible = pcm.some((sample) => Math.abs(sample) > 0.005);
      if (fallback) {
        if (audible) fallback.feedMixedAudio(pcm, at);
        return;
      }
      const frame = {pcm, at, audible};
      audioEnd = at + pcm.length / SAMPLE_RATE * 1000;
      if (audible) lastSpeechEnd = audioEnd;
      frames.push(frame);
      while (frames[0] && frames[0].at < audioEnd - FALLBACK_BUFFER_MS) frames.shift();
      if (!socket) start();
      else if (options.language() !== language) useFallback('transcription language changed');
      else if (ready) send(frame);
    },
    recordHint(name, at, isEnd) {
      if (fallback) { fallback.recordHint(name, at, isEnd); return; }
      for (const [candidate, hint] of hints) {
        if ((hint.end ?? hint.start) < at - FALLBACK_BUFFER_MS) hints.delete(candidate);
      }
      if (!isEnd) hints.set(name, {start: hints.get(name)?.end === undefined ? hints.get(name)?.start ?? at : at});
      else {
        const hint = hints.get(name);
        if (hint) hint.end = at;
      }
    },
    recordTransportEvent: (event) => fallback?.recordTransportEvent?.(event),
    recordCaptionName: (name, at) => fallback?.recordCaptionName?.(name, at),
    recordRosterName: (name, at) => fallback?.recordRosterName?.(name, at),
    recordRosterCoverage: (named, participants, at) => fallback?.recordRosterCoverage?.(named, participants, at),
    missingRanges: () => fallback?.missingRanges?.() ?? [],
    async stop() {
      stopping = true;
      clearTimeout(handshake);
      if (!fallback && frames.length && (!ready || lastSpeechEnd > committedThrough + 100)) {
        if (socket?.readyState === 1 && ready) {
          await new Promise<void>((resolve) => {
            const deadline = setTimeout(resolve, 1500);
            finish = () => { clearTimeout(deadline); resolve(); };
            socket!.send(audioChunk(new Float32Array(1600), true), (error) => { if (error) finish?.(); });
          });
          finish = undefined;
        }
        if (lastSpeechEnd > committedThrough + 300 && (partial || !ready)) useFallback('last turn did not commit');
      }
      stopped = true;
      socket?.close();
      retractPartial();
      frames.length = 0;
      await fallback?.stop();
    },
  };
}
