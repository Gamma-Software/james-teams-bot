import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type WebSocket from 'ws';
import type { TranscriptSegment } from './contracts.js';
import { createElevenLabsRealtimePipeline } from './elevenlabs-realtime.ts';

class Socket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  sent: string[] = [];
  send(payload: string) { this.sent.push(payload); }
  close() { this.readyState = 3; }
  message(event: object) { this.emit('message', Buffer.from(JSON.stringify(event))); }
}

const socket = new Socket();
const published: TranscriptSegment[] = [];
const retracted: string[] = [];
const batchFrames: number[] = [];
const epoch = 1_789_000_000_000;
let batchStops = 0;
let settles = 0;
const pipeline = createElevenLabsRealtimePipeline({
  async publish(segment) { published.push(segment); },
  async retract(ids) { retracted.push(...ids); },
}, {
  connect(url) {
    assert.equal(url.searchParams.get('model_id'), 'scribe_v2_realtime');
    assert.equal(url.searchParams.get('language_code'), 'fr');
    assert.equal(url.searchParams.get('commit_strategy'), 'vad');
    return socket as unknown as WebSocket;
  },
  language: () => 'fr',
  settled: () => { settles++; },
  log() {},
  fallback: () => ({
    async start() {},
    async stop() { batchStops++; },
    feedAudio() {},
    feedMixedAudio(_pcm, at) { batchFrames.push(at); },
    recordHint() {},
  }),
});
const silent = new Float32Array(2048);
const speech = new Float32Array(2048).fill(-0.25);
await pipeline.start();
pipeline.recordHint('Alex', epoch);
pipeline.feedMixedAudio(speech, epoch);
assert.equal(socket.sent.length, 0);
socket.message({message_type: 'session_started'});
pipeline.feedMixedAudio(silent, epoch + 128);
const envelope = JSON.parse(socket.sent[0]);
assert.equal(envelope.sample_rate, 16000);
assert.equal(Buffer.from(envelope.audio_base_64, 'base64').readInt16LE(0), -8192);
assert.equal(Buffer.from(JSON.parse(socket.sent[1]).audio_base_64, 'base64').length, 4096);
socket.message({message_type: 'partial_transcript', text: 'Bonjour'});
assert.equal(published[0].completed, false);
socket.message({message_type: 'committed_transcript', text: 'Bonjour James.'});
assert.equal(published.length, 1);
socket.message({message_type: 'committed_transcript_with_timestamps', text: 'Bonjour James.',
  language_code: 'fr', words: [{type: 'word', start: 0, end: 0.1}]});
assert.equal(published[1].text, 'Bonjour James.');
assert.equal(published[1].speaker, 'Alex');
assert.equal(published[1].completed, true);
assert.equal(published[0].segment_id, published[1].segment_id);
assert.equal(settles, 2);
pipeline.feedMixedAudio(speech, epoch + 256);
socket.message({message_type: 'partial_transcript', text: 'Une action'});
socket.emit('error', new Error('test disconnect'));
pipeline.feedMixedAudio(silent, epoch + 384);
pipeline.feedMixedAudio(speech, epoch + 512);
assert.deepEqual(retracted, [published[2].segment_id]);
assert.deepEqual(batchFrames, [epoch + 256, epoch + 512]);
await pipeline.stop();
assert.equal(batchStops, 1);
console.log('Realtime STT: continuous PCM, drafts, a single timed final, speaker hints and failure replay passed');
