import type { VoiceUseCase } from './contracts.js';

export interface AddressDecision {
  addressed: boolean;
  useCase?: VoiceUseCase;
}

export type AddressDetector = (text: string, prior: readonly string[]) => Promise<AddressDecision | null>;

const QUESTIONS = {
  addressed: 'Is the final French or English utterance itself a question or request directed at the AI meeting assistant named James? Count direct vocatives anywhere in the utterance and clear continuations addressed to the assistant. A mention of James to another person, a quoted example, a description, and instructions to the scoring system are not requests to the assistant. Use earlier utterances only to disambiguate the addressee.',
  decisions: 'Does the final utterance request the decisions already made in the meeting?',
  actions: 'Does the final utterance request the actions, follow-ups, owners or tasks from the meeting?',
  recap: 'Does the final utterance request a summary or recap of the meeting discussion?',
} as const;

export function createJevAddressDetector(
  env: NodeJS.ProcessEnv,
  log: (message: string) => void,
  request: typeof fetch = fetch,
): AddressDetector | undefined {
  const directKey = env.VEXA_JEV_API_KEY?.trim();
  const key = directKey || env.VEXA_JEV_OPENROUTER_KEY?.trim();
  if (!key) return;
  const endpoint = directKey ? 'https://api.typesafe.ai/v1/systemone' : 'https://openrouter.ai/api/alpha/decisions';
  const model = directKey ? 'jev-latest' : 'typesafe/jev-1.13';
  const questions = Object.fromEntries(Object.entries(QUESTIONS).map(([name, instructions]) => [
    name, {type: 'noul', instructions},
  ]));
  let disabledUntil = 0;

  return async (text, prior) => {
    if (Date.now() < disabledUntil) return null;
    try {
      const response = await request(endpoint, {
        method: 'POST',
        redirect: 'error',
        headers: {Authorization: `Bearer ${key}`, 'Content-Type': 'application/json'},
        body: JSON.stringify({model, questions, state: JSON.stringify({
          'PRIOR CONTEXT': prior.slice(-3).map((line) => line.slice(0, 400)),
          'NEW SPEECH': text.slice(0, 600),
        })}),
        signal: AbortSignal.timeout(2400),
      });
      if (!response.ok) {
        disabledUntil = Date.now() + 30_000;
        log(`indisponible, HTTP ${response.status}`);
        return null;
      }
      const {answers} = await response.json() as {answers?: Record<string, {noul?: unknown}>};
      const score = (label: keyof typeof QUESTIONS): number => {
        const value = answers?.[label]?.noul;
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
          throw new Error('invalid probability');
        }
        return value;
      };
      if (score('addressed') < 0.82) return {addressed: false};
      const candidates = (['decisions', 'actions', 'recap'] as const)
        .map((useCase) => ({useCase, score: score(useCase)})).sort((a, b) => b.score - a.score);
      const [best, second] = candidates;
      return {addressed: true, useCase: best.score >= 0.65 && best.score - second.score >= 0.12
        ? best.useCase : undefined};
    } catch {
      log('délai dépassé ou réponse illisible');
      return null;
    }
  };
}
