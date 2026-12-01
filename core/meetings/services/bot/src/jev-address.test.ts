import assert from 'node:assert/strict';
import { createJevAddressDetector } from './jev-address.ts';
import { createVoiceTurn } from './voice-turn.ts';

function scores(addressed: number, decisions: number, actions: number, recap: number): Response {
  return Response.json({answers: {addressed: {noul: addressed}, decisions: {noul: decisions},
    actions: {noul: actions}, recap: {noul: recap}}});
}

assert.equal(createJevAddressDetector({}, () => {}), undefined);
const seen: {url: string; state: Record<string, unknown>}[] = [];
const detect = createJevAddressDetector({VEXA_JEV_API_KEY: 'test'}, () => {}, async (url, init) => {
  assert.equal(typeof init?.body, 'string');
  const {state, questions, model} = JSON.parse(init!.body as string);
  assert.equal(model, 'jev-latest');
  assert.equal(questions.addressed.type, 'noul');
  seen.push({url: String(url), state: JSON.parse(state)});
  switch (JSON.parse(state)['NEW SPEECH']) {
    case 'James, tu étais mentionné dans le document.': return scores(0.19, 0.01, 0.01, 0.01);
    case 'On a retenu la livraison vendredi.': return scores(0.07, 0.01, 0.01, 0.01);
    case 'Tu peux nous rappeler ce qu’on a retenu, James ?': return scores(0.96, 0.84, 0.09, 0.03);
    default: return scores(0.9, 0.55, 0.58, 0.54);
  }
})!;

let sequence = 0;
const hands: boolean[] = [];
const spoken: string[] = [];
const turn = createVoiceTurn({
  detectAddress: detect,
  async setHand(raised) { hands.push(raised); return true; },
  async speak(text) { spoken.push(text); },
  async sendChat() { throw new Error('Unexpected chat fallback'); },
  onError(error) { throw error; },
});
function speech(text: string, completed = true) {
  return turn.accept({segment_id: String(++sequence), speaker: 'Alex', start: 0, end: 1, text, completed});
}

await speech('James, résume.', false);
assert.equal(seen.length, 0);
await speech('James, tu étais mentionné dans le document.');
assert.deepEqual(spoken, []);
await speech('On a retenu la livraison vendredi.');
await speech('Tu peux nous rappeler ce qu’on a retenu, James ?');
assert.deepEqual(hands, []);
assert.match(spoken[0], /décisions prises/);
assert.equal(seen[2].url, 'https://api.typesafe.ai/v1/systemone');
assert.deepEqual(seen[2].state['PRIOR CONTEXT'],
  ['James, tu étais mentionné dans le document.', 'On a retenu la livraison vendredi.']);
await speech('Oui, James.');
assert.deepEqual(hands, [true]);
assert.equal(seen.length, 3, 'Confirmation is handled by the voice workflow');
await speech('Oui, James.');
assert.match(spoken[1], /vendredi/);
await speech('Et toi, qu’est-ce que tu en penses, James ?');
assert.match(spoken[2], /préciser/);
await speech('Oui, James.');
assert.deepEqual(hands, [true, false]);
await turn.stop();

let failures = 0;
const unavailable = createJevAddressDetector({VEXA_JEV_OPENROUTER_KEY: 'test'}, () => {}, async (url) => {
  assert.equal(url, 'https://openrouter.ai/api/alpha/decisions');
  failures++;
  return new Response(null, {status: 429});
})!;
assert.equal(await unavailable('James, résume.', []), null);
assert.equal(await unavailable('James, résume.', []), null);
assert.equal(failures, 1);
console.log('Jev: direct address, incidental mention, one scored final, clarification, human confirmation and rate limit passed');
