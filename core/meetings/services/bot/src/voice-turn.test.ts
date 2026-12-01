import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type { TranscriptSegment } from './contracts.js';
import { parseAct } from './contracts.ts';
import { createActDispatch } from './act-dispatch.ts';
import { createVoiceTurn, type VoiceDialog } from './voice-turn.ts';

let sequence = 0;
function utterance(text: string, overrides: Partial<TranscriptSegment> = {}): TranscriptSegment {
  return { segment_id: String(++sequence), start: 0, end: 1, speaker: 'Participant', completed: true, text, ...overrides };
}

const hand: boolean[] = [];
const spoken: string[] = [];
const chatFallbacks: string[] = [];
const errors: unknown[] = [];
let allowRaise = true;
let finishLowering: (() => void) | undefined;
let blockLowering = false;
let finishAcknowledgment: (() => void) | undefined;
let blockAcknowledgment = true;
const voice = createVoiceTurn({
  async setHand(raised) {
    hand.push(raised);
    if (!raised && blockLowering) await new Promise<void>((resolve) => { finishLowering = resolve; });
    return !raised || allowRaise;
  },
  async speak(text) {
    spoken.push(text);
    if (blockAcknowledgment) await new Promise<void>((resolve) => { finishAcknowledgment = resolve; });
  },
  async sendChat(text) { chatFallbacks.push(text); },
  onError(error) { errors.push(error); },
  approvalWindowMs: 20,
});

await voice.accept(utterance('Oui, Vexa.'));
await voice.accept(utterance('Vexa, résume.', { completed: false }));
await voice.accept(utterance('Vexa, résume.', { source: 'chat' }));
assert.deepEqual(hand, []);
assert.deepEqual(spoken, []);

await voice.accept(utterance('On a décidé de livrer vendredi.'));
const request = utterance('Vexa, quelles décisions a-t-on prises ?');
const acknowledgment = voice.accept(request);
assert.deepEqual(spoken, ['OK, très bien. Tu veux que je retrouve les décisions prises dans la réunion. Tu confirmes ?']);
assert.deepEqual(hand, []);
await voice.accept(request);
assert.equal(spoken.length, 1);
blockAcknowledgment = false;
finishAcknowledgment!();
await acknowledgment;
assert.deepEqual(hand, []);
await delay(30); // The floor timer has not started.
assert.deepEqual(chatFallbacks, []);
await voice.accept(utterance('Oui, Vexa.'));
assert.deepEqual(hand, [true]);
assert.equal(spoken.length, 1);

blockLowering = true;
const approval = utterance('Oui, Vexa !');
const speaking = voice.accept(approval);
assert.deepEqual(hand, [true, false]);
assert.equal(spoken.length, 2);
assert.match(spoken[1], /livrer vendredi/);
await voice.accept(approval);
await voice.accept(utterance('Oui, Vexa.'));
assert.equal(spoken.length, 2);
finishLowering!();
await speaking;
blockLowering = false;

assert.deepEqual(chatFallbacks, []);
blockLowering = true;
await voice.accept(utterance('Vexa, résume.'));
assert.equal(spoken[2], 'Très bien. Tu veux un résumé de la discussion. Tu confirmes ?');
await voice.accept(utterance('Oui, Vexa.'));
await delay(50);
assert.deepEqual(hand, [true, false, true, false]);
await voice.accept(utterance('Oui, Vexa.'));
assert.equal(spoken.length, 3);
assert.deepEqual(chatFallbacks, []);
finishLowering!();
await delay(0);
assert.equal(chatFallbacks.length, 1);
assert.match(chatFallbacks[0], /livrer vendredi/);
blockLowering = false;

allowRaise = false;
await voice.accept(utterance('Vexa, résume.'));
await voice.accept(utterance('Oui, Vexa.'));
assert.equal(spoken.length, 4);
assert.deepEqual(hand, [true, false, true, false, true]);
allowRaise = true;
await voice.accept(utterance('Vexa, résume.'));
await voice.accept(utterance('Oui, Vexa.'));
await voice.accept(utterance('Non, Vexa.'));
await delay(50);
assert.equal(chatFallbacks.length, 1);
await voice.accept(utterance('Vexa, résume.'));
await voice.accept(utterance('Oui, Vexa.'));
await voice.stop();
await voice.accept(utterance('Vexa, résume.'));
await delay(50);
assert.equal(chatFallbacks.length, 1);
assert.deepEqual(hand, [true, false, true, false, true, true, false, true, false]);
assert.deepEqual(errors, []);
console.log('Voice turns: immediate varied acknowledgments, approval, immediate speech, deduplication, chat fallback, cancellation and stop passed');

const aliasHand: boolean[] = [];
const aliasReplies: string[] = [];
const aliasVoice = createVoiceTurn({
  async setHand(raised) { aliasHand.push(raised); return true; },
  async speak(text) { aliasReplies.push(text); },
  async sendChat() { throw new Error('Unexpected chat fallback'); },
  onError(error) { throw error; },
});
await aliasVoice.accept(utterance('Oui, avec ça.'));
await aliasVoice.accept(utterance('Avec ça on a décidé de livrer vendredi.'));
assert.deepEqual(aliasHand, []);
await aliasVoice.accept(utterance("Avec ça qu’elle décision à ton prise."));
await aliasVoice.accept(utterance("Oui avec ça."));
await aliasVoice.accept(utterance("Oui avec ça."));
assert.deepEqual(aliasHand, [true, false]);
assert.match(aliasReplies[1], /livrer vendredi/);
await aliasVoice.stop();

const jamesHand: boolean[] = [];
const jamesReplies: string[] = [];
const james = createVoiceTurn({
  async setHand(raised) { jamesHand.push(raised); return true; },
  async speak(text) { jamesReplies.push(text); },
  async sendChat() { throw new Error('Unexpected chat fallback'); },
  onError(error) { throw error; },
});
await james.accept(utterance('Oui, James.'));
await james.accept(utterance('On a décidé de livrer vendredi.'));
await james.accept(utterance('James, quelles décisions a-t-on prises ?'));
assert.deepEqual(jamesHand, []);
assert.deepEqual(jamesReplies, ['OK, très bien. Tu veux que je retrouve les décisions prises dans la réunion. Tu confirmes ?']);
await james.accept(utterance('Oui, James.'));
assert.deepEqual(jamesHand, [true]);
await james.accept(utterance('Oui, James.'));
assert.deepEqual(jamesHand, [true, false]);
assert.match(jamesReplies[1], /livrer vendredi/);
await james.stop();

let clock = 10_000;
let activity = {available: true, lastRemoteAudioAt: clock, lastRemoteFrameAt: clock};
const quietHand: boolean[] = [];
const quietReplies: string[] = [];
const quietVoice = createVoiceTurn({
  activity: {snapshot: () => activity},
  now: () => clock,
  async setHand(raised) { quietHand.push(raised); return true; },
  async speak(text) { quietReplies.push(text); },
  async sendChat() { throw new Error('Unexpected chat fallback'); },
  onError(error) { throw error; },
});
await quietVoice.accept(utterance('James, résume la discussion.'));
await quietVoice.accept(utterance('Oui, James.'));
clock += 1_900;
activity.lastRemoteFrameAt = clock;
await delay(130);
assert.deepEqual(quietReplies, ['OK, très bien. Tu veux un résumé de la discussion. Tu confirmes ?']);
activity.lastRemoteAudioAt = clock; // Another participant speaks while the hand is up.
clock += 2_000;
await delay(130);
assert.equal(quietReplies.length, 1); // Missing frames are not silence.
activity.lastRemoteFrameAt = clock;
await delay(130);
assert.equal(quietReplies.length, 2);
assert.deepEqual(quietHand, [true, false]);
await quietVoice.stop();
console.log('Voice turns: two-second silence, speech resets and stale-capture protection passed');

const written = createVoiceTurn({
  async setHand() { throw new Error('A written question should not touch the hand'); },
  async speak() { throw new Error('A written question should not use the microphone'); },
  async sendChat() { throw new Error('Unexpected chat fallback'); },
  onError(error) { throw error; },
});
await written.accept(utterance('On a décidé de livrer vendredi.'));
assert.equal(written.replyToChat('James est dans la réunion.'), undefined);
assert.equal(written.replyToChat('Peux-tu demander à @James ?'), undefined);
assert.equal(written.replyToChat('@James'), undefined);
assert.match(written.replyToChat('James, quelles décisions ?')!, /livrer vendredi/);
assert.match(written.replyToChat('@James AI Agent quelles décisions ?')!, /livrer vendredi/);
await written.stop();
assert.equal(written.replyToChat('James, quelles décisions ?'), undefined);
console.log('Teams chat requests: direct addressing and written reply validated');

let releaseOnStop: (() => void) | undefined;
const stoppingDuringAck = createVoiceTurn({
  async setHand() { throw new Error('Stopped bot must not raise its hand'); },
  async speak() { await new Promise<void>((resolve) => { releaseOnStop = resolve; }); },
  async sendChat() { throw new Error('Stopped bot must not post a fallback'); },
  onError(error) { throw error; },
});
const stopRequest = stoppingDuringAck.accept(utterance('James, résume.'));
await stoppingDuringAck.stop();
releaseOnStop!();
await stopRequest;

const spokenActions: string[] = [];
const reformulation = createVoiceTurn({
  async setHand() { return true; },
  async speak(text) { spokenActions.push(text); },
  async sendChat() { throw new Error('Unexpected chat fallback'); },
  onError(error) { throw error; },
});
await reformulation.accept(utterance('Il faut relire le dossier.'));
await reformulation.accept(utterance('James, quelles sont les actions ?'));
assert.deepEqual(spokenActions, ['OK, très bien. Tu veux que je relève les actions à faire. Tu confirmes ?']);
await reformulation.accept(utterance('Oui, James.'));
await reformulation.accept(utterance('Oui, James.'));
assert.match(spokenActions[1], /relire le dossier/);
await reformulation.accept(utterance('James, merci de réserver un train'));
assert.equal(spokenActions[2], 'Très bien. J’ai entendu « merci de réserver un train ». Tu peux préciser ?');
await reformulation.accept(utterance('Oui, James.'));
await reformulation.accept(utterance('Oui, James.'));
assert.equal(spokenActions.length, 3);
await reformulation.stop();
console.log('Voice turns: spoken recap of the interpreted task matches the prepared reply');

const confirmationEvents: string[] = [];
const attempts: boolean[] = [];
const confirmation = createVoiceTurn({
  confirmationWindowMs: 25,
  async setHand(raised) { attempts.push(raised); return true; },
  async speak() {},
  async sendChat() { throw new Error('Unconfirmed request must not post'); },
  onConfirmation(status) { confirmationEvents.push(status); },
  onError(error) { throw error; },
});
await confirmation.accept(utterance('James, résume.'));
await confirmation.accept(utterance('Non, James.'));
await confirmation.accept(utterance('Oui, James.'));
await confirmation.accept(utterance('James, quelles sont les actions ?'));
await delay(60);
await confirmation.accept(utterance('Oui, James.'));
await confirmation.accept(utterance('James, quelles décisions ?'));
await confirmation.stop();
await delay(60);
assert.deepEqual(attempts, []);
assert.deepEqual(confirmationEvents, ['requested', 'declined', 'requested', 'expired', 'requested']);
console.log('Voice turns: refusal, expired confirmation and stop never start an unconfirmed request');

const dashboardEvents: string[] = [];
const dashboardHand: boolean[] = [];
const dashboardSpeech: string[] = [];
const dashboardTurn = createVoiceTurn({
  async setHand(raised) { dashboardHand.push(raised); return true; },
  async speak(text) { dashboardSpeech.push(text); },
  async sendChat() { throw new Error('Unexpected chat fallback'); },
  onConfirmation(status) { dashboardEvents.push(status); },
  onError(error) { throw error; },
});
const dispatch = createActDispatch({
  requestVoice: dashboardTurn.request,
  speak: {
    async speak() { throw new Error('A preset must use the confirmation flow'); },
    async stop() { throw new Error('Unexpected manual stop'); },
  },
  chat: { async send() { throw new Error('Unexpected direct chat'); } },
});
assert.equal(parseAct({action: 'voice_request', use_case: 'other'}), null);
assert.equal(parseAct({action: 'voice_request'}), null);
const actions = parseAct({action: 'voice_request', use_case: 'actions'})!;
const decisions = parseAct({action: 'voice_request', use_case: 'decisions'})!;
await dashboardTurn.accept(utterance('Il faut préparer la revue.'));
await dispatch(actions);
await dispatch(decisions); // Keep the pending request when another click arrives.
assert.deepEqual(dashboardHand, []);
assert.deepEqual(dashboardSpeech, ['OK, très bien. Tu veux que je relève les actions à faire. Tu confirmes ?']);
await dashboardTurn.accept(utterance('Non, James.'));
assert.deepEqual(dashboardHand, []);
await dispatch(actions);
await dashboardTurn.accept(utterance('Oui, James.'));
assert.deepEqual(dashboardHand, [true]);
await dashboardTurn.accept(utterance('Oui, James.'));
assert.deepEqual(dashboardHand, [true, false]);
assert.match(dashboardSpeech[2], /préparer la revue/);
assert.deepEqual(dashboardEvents, ['requested', 'declined', 'requested', 'confirmed']);
await dashboardTurn.stop();
console.log('Dashboard presets: dispatch, confirmation, cancellation and duplicate protection passed');

const dialogUpdates: (VoiceDialog | null)[] = [];
const dialogHand: boolean[] = [];
const dialogSpeech: string[] = [];
const conversation = createVoiceTurn({
  async setHand(raised) { dialogHand.push(raised); return true; },
  async speak(text) { dialogSpeech.push(text); },
  async sendChat() { throw new Error('Unexpected fallback'); },
  onConfirmation() {},
  onDialog(dialog) { dialogUpdates.push(dialog && structuredClone(dialog)); },
  onError(error) { throw error; },
});
const latest = () => dialogUpdates.at(-1)!;
const write = (text: string) => conversation.feedback(latest().id, latest().revision, text);
await conversation.accept(utterance('On a décidé de prendre un prestataire.'));
await conversation.accept(utterance('Il faut revoir le planning demain.'));
await conversation.accept(utterance('Il faut relire le contrat.'));
await conversation.request('decisions');
const original = latest();
assert.match(original.messages[0].text, /décisions/);
await write('Non, ça ne va pas.');
assert.equal(latest().canConfirm, false);
assert.match(latest().messages[2].text, /Qu’est-ce que tu veux/);
await write('Oui.');
await conversation.accept(utterance('Oui, James.'));
assert.deepEqual(dialogHand, []);
await write('Je veux les actions sur le planning plutôt que les décisions.');
assert.equal(latest().canConfirm, true);
assert.match(latest().messages.at(-1)!.text, /actions.+planning/);
await conversation.feedback(original.id, original.revision, 'Je confirme.');
assert.deepEqual(dialogHand, []);
assert.equal(dialogSpeech.length, 1, 'Corrections stay in the dashboard');
await write('Je confirme.');
assert.deepEqual(dialogHand, [true]);
assert.deepEqual(latest().messages, []);
assert.equal(latest().status, 'confirmed');
await conversation.accept(utterance('Oui, James.'));
assert.match(dialogSpeech[1], /revoir le planning/);
assert.doesNotMatch(dialogSpeech[1], /prestataire|contrat/);
await conversation.request('recap');
await write('Annule.');
assert.equal(latest().status, 'declined');
assert.deepEqual(dialogHand, [true, false]);
await conversation.stop();
assert.equal(dialogUpdates.at(-1), null);
console.log('Temporary chat: corrections, targeted answers, stale confirmation, cancel and cleanup passed');
