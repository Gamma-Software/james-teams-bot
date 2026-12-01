import { randomUUID } from 'node:crypto';
import type { RemoteAudioActivitySource } from './aloneness.js';
import type { TranscriptSegment, VoiceUseCase } from './contracts.js';
import type { AddressDetector } from './jev-address.js';

const CONFIRMATION_WINDOW_MS = 90_000;
const APPROVAL_WINDOW_MS = 10_000;
const QUIET_WINDOW_MS = 2_000;
const FRAME_FRESHNESS_MS = 1_500;
const QUIET_CHECK_MS = 100;
const MAX_CONTEXT_LINES = 40;
const MAX_REPLY_LENGTH = 500;
const MAX_DIALOG_MESSAGES = 16;
const ACKNOWLEDGMENTS = [
  'OK, très bien.',
  'Très bien.',
  'Bien reçu.',
  'D’accord.',
  'Compris.',
  'Oui, je vois.',
  'Entendu.',
  'C’est clair.',
  'C’est noté.',
  'Parfait.',
];
const SPOKEN_NAME = '(?:james|djems|veksa|vexa|avec [cç]a)';
const approval = new RegExp(`^(?:oui ${SPOKEN_NAME}|${SPOKEN_NAME} oui|oui relaxa)$`);
const refusal = new RegExp(`^(?:non ${SPOKEN_NAME}|${SPOKEN_NAME} annule)$`);
const address = new RegExp(`^(?:dis )?(${SPOKEN_NAME})\\b[\\s,.:!?-]*`, 'i');
const UNDERSTOOD_REQUEST = {
  decisions: 'Tu veux que je retrouve les décisions prises dans la réunion.',
  actions: 'Tu veux que je relève les actions à faire.',
  recap: 'Tu veux un résumé de la discussion.',
} satisfies Record<VoiceUseCase, string>;
const CLARIFY = 'Qu’est-ce que tu veux que je change ? Je peux retrouver les décisions, lister les actions ou résumer la discussion.';

type DialogMessage = { role: 'james' | 'user'; text: string };
export type VoiceDialog = {
  id: string;
  revision: number;
  status: 'pending' | 'confirmed' | 'declined' | 'expired';
  expiresAt: number;
  canConfirm: boolean;
  messages: DialogMessage[];
};

function fold(text: string): string {
  return text.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
}

function meetingIntent(request: string): VoiceUseCase | undefined {
  const query = fold(request);
  if (/\b(decisions?|decide|retenu|acte)\b/.test(query)) return 'decisions';
  if (/\b(actions?|taches?|suivis?)\b/.test(query)) return 'actions';
  if (/\b(resum[ea]|recapitul[ea]|synthese|recap|compte rendu)\b/.test(query)) return 'recap';
}

function prepareReply(intent: VoiceUseCase | undefined, context: string[], topic?: string): string {
  let lines;
  let intro;
  if (intent === 'decisions') {
    lines = context.filter((line) => /\b(decid\w*|valid\w*|retenu|acte|on part sur)\b/.test(fold(line)));
    intro = 'Voici les passages où une décision semble avoir été prise. ';
  } else if (intent === 'actions') {
    lines = context.filter((line) => /\b(action|tache|je vais|il faut|on doit|tu peux|s.occupe)\b/.test(fold(line)));
    intro = 'Voici les passages qui semblent contenir des actions. ';
  } else if (intent === 'recap') {
    lines = context;
    intro = 'Voici les derniers points évoqués. ';
  } else {
    return 'Pour ce test, je peux retrouver des décisions, relever des actions ou récapituler la discussion.';
  }
  if (topic) {
    const words = fold(topic).match(/[a-z0-9]{3,}/g) ?? [];
    lines = lines.filter((line) => words.every((word) => fold(line).includes(word)));
  }
  if (!lines.length) return 'Je n’ai pas trouvé de passage correspondant dans la transcription récente.';
  const excerpt = lines.slice(-3).map((line) => line.replace(/[.!?]+$/, '')).join('. ');
  return (intro + excerpt).slice(0, MAX_REPLY_LENGTH - 1).trimEnd() + '.';
}

interface VoiceTurnOptions {
  setHand(raised: boolean): Promise<boolean>;
  speak(text: string): Promise<void>;
  sendChat(text: string): Promise<void>;
  onError(error: unknown): void;
  confirmationWindowMs?: number;
  approvalWindowMs?: number;
  onConfirmation?(status: 'requested' | 'confirmed' | 'declined' | 'expired'): void;
  onDialog?(dialog: VoiceDialog | null): void;
  detectAddress?: AddressDetector;
  activity?: RemoteAudioActivitySource;
  now?: () => number;
}

/** One pending request per Teams bot, confirmed through finalized transcript segments. */
export function createVoiceTurn(options: VoiceTurnOptions) {
  const context: string[] = [];
  const seen = new Set<string>();
  let state: 'idle' | 'confirming' | 'raising' | 'waiting' | 'speaking' | 'lowering' = 'idle';
  let stopped = false;
  let answer = '';
  let pendingIntent: VoiceUseCase | undefined;
  let pendingTopic: string | undefined;
  let dialog: VoiceDialog | undefined;
  let nextAcknowledgment = 0;
  let requestVersion = 0;
  let detecting = false;
  const recentSpeech: string[] = [];
  type Candidate = {text: string; prior: string[]; explicit: string; intent?: VoiceUseCase; at: number};
  const candidates: Candidate[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let quietTimer: ReturnType<typeof setInterval> | undefined;
  const now = options.now ?? Date.now;

  function clearWaitingTimers(): void {
    clearTimeout(timer);
    clearInterval(quietTimer);
  }

  async function speak(): Promise<void> {
    if (state !== 'waiting' || stopped) return;
    clearWaitingTimers();
    state = 'speaking';
    try {
      // Release the floor signal without delaying speech for the Teams UI.
      const lowering = options.setHand(false).catch(options.onError);
      try {
        await options.speak(answer);
      } finally {
        await lowering;
      }
    } finally {
      state = 'idle';
    }
  }

  function watchForQuiet(activity: RemoteAudioActivitySource, raisedAt: number): void {
    quietTimer = setInterval(() => {
      const sample = activity.snapshot();
      const time = now();
      if (!sample.available || sample.lastRemoteFrameAt === undefined
          || time - sample.lastRemoteFrameAt > FRAME_FRESHNESS_MS
          || sample.lastRemoteAudioAt === undefined) return;
      if (time - Math.max(raisedAt, sample.lastRemoteAudioAt) >= QUIET_WINDOW_MS) {
        void speak().catch(options.onError);
      }
    }, QUIET_CHECK_MS);
    quietTimer.unref?.();
  }

  async function closeWaitingTurn(writeReply = false): Promise<void> {
    if (state !== 'waiting') return;
    clearWaitingTimers();
    state = 'lowering';
    try {
      await options.setHand(false).catch(options.onError);
      if (writeReply && !stopped) await options.sendChat(answer);
    } finally {
      state = 'idle';
    }
  }

  function dismissConfirmation(status?: 'declined' | 'expired'): void {
    if (state !== 'confirming') return;
    clearTimeout(timer);
    pendingIntent = undefined;
    pendingTopic = undefined;
    state = 'idle';
    if (status) closeDialog(status);
  }

  function closeDialog(status: 'confirmed' | 'declined' | 'expired'): void {
    if (dialog) {
      options.onDialog?.({ ...dialog, revision: dialog.revision + 1, status, canConfirm: false, messages: [] });
      dialog = undefined;
    }
    options.onConfirmation?.(status);
  }

  async function confirmRequest(): Promise<void> {
    if (!dialog?.canConfirm) return;
    if (now() >= dialog.expiresAt) {
      dismissConfirmation('expired');
      return;
    }
    clearTimeout(timer);
    const intent = pendingIntent;
    const topic = pendingTopic;
    pendingIntent = undefined;
    pendingTopic = undefined;
    state = 'raising';
    try {
      closeDialog('confirmed');
      answer = prepareReply(intent, context, topic);
      const raised = await options.setHand(true);
      if (stopped) {
        await options.setHand(false);
        state = 'idle';
        return;
      }
      if (!raised) {
        state = 'idle';
        return;
      }
      state = 'waiting';
      if (options.activity) watchForQuiet(options.activity, now());
      timer = setTimeout(() => { void closeWaitingTurn(true).catch(options.onError); }, options.approvalWindowMs ?? APPROVAL_WINDOW_MS);
      timer.unref?.();
    } catch (error) {
      state = 'idle';
      throw error;
    }
  }

  function publishDialog(): void {
    if (!dialog) return;
    clearTimeout(timer);
    const windowMs = options.confirmationWindowMs ?? CONFIRMATION_WINDOW_MS;
    dialog.expiresAt = now() + windowMs;
    options.onDialog?.(dialog);
    timer = setTimeout(() => dismissConfirmation('expired'), windowMs);
    timer.unref?.();
  }

  async function requestConfirmation(understood: string, intent: VoiceUseCase | undefined): Promise<void> {
    if (stopped || state !== 'idle') return;
    requestVersion++;
    state = 'speaking';
    try {
      const acknowledgment = ACKNOWLEDGMENTS[nextAcknowledgment];
      nextAcknowledgment = (nextAcknowledgment + 1) % ACKNOWLEDGMENTS.length;
      const followUp = intent ? 'Tu confirmes ?' : 'Tu peux préciser ?';
      await options.speak(`${acknowledgment} ${understood} ${followUp}`);
      if (stopped) {
        state = 'idle';
        return;
      }
      pendingIntent = intent;
      state = 'confirming';
      options.onConfirmation?.('requested');
      dialog = {
        id: randomUUID(), revision: 0, status: 'pending', expiresAt: 0, canConfirm: Boolean(intent),
        messages: [{role: 'james', text: intent ? `${understood} Tu confirmes ?` : `${understood} ${CLARIFY}`}],
      };
      publishDialog();
    } catch (error) {
      state = 'idle';
      throw error;
    }
  }

  function remember(text: string): void {
    if (!text) return;
    context.push(text.slice(0, MAX_REPLY_LENGTH));
    if (context.length > MAX_CONTEXT_LINES) context.shift();
  }

  function reformulate(request: string, intent?: VoiceUseCase): Promise<void> {
    const understood = intent
      ? UNDERSTOOD_REQUEST[intent]
      : `J’ai entendu « ${request.slice(0, 160).trimEnd()}${request.length > 160 ? '…' : ''} ».`;
    return requestConfirmation(understood, intent);
  }

  async function detect(detector: AddressDetector): Promise<void> {
    if (detecting) return;
    detecting = true;
    try {
      while (!stopped && candidates.length) {
        const candidate = candidates.shift()!;
        if (state !== 'idle' || now() - candidate.at > 6_000) {
          if (!candidate.explicit) remember(candidate.text);
          continue;
        }
        const version = requestVersion;
        const decision = await detector(candidate.text, candidate.prior);
        if (stopped) return;
        if (state !== 'idle' || requestVersion !== version) {
          if (!candidate.explicit) remember(candidate.text);
          continue;
        }
        if (decision?.addressed) await reformulate(candidate.explicit || candidate.text, decision.useCase);
        else if (!decision && candidate.explicit) await reformulate(candidate.explicit, candidate.intent);
        else remember(candidate.text);
      }
    } finally {
      detecting = false;
    }
  }

  async function feedback(dialogId: string, revision: number, message: string): Promise<void> {
    if (stopped || state !== 'confirming' || dialog?.id !== dialogId || dialog.revision !== revision) return;
    if (now() >= dialog.expiresAt) {
      dismissConfirmation('expired');
      return;
    }
    const text = message.trim();
    const normalized = fold(text).replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
    if (/^(?:annule(?: la demande)?|j annule|laisse tomber)$/.test(normalized)) {
      dismissConfirmation('declined');
      return;
    }
    let reply = CLARIFY;
    if (/^(?:oui(?: james| je confirme)?|je confirme|confirme|valide)$/.test(normalized)) {
      if (dialog.canConfirm) await confirmRequest();
      if (!dialog) return;
    } else {
      const requested = text.split(/\bmais\b/i).at(-1)!;
      const correction = requested.split(/\b(?:pas (?:les|des|la|le|un|une)|plut[oô]t que|au lieu de)\b/i, 1)[0];
      const scope = /\b(?:sur|concernant|au sujet de)\s+(.+)/i.exec(correction);
      const topic = scope?.[1]
        .replace(/^[\s«"']+|[\s.!?»"']+$/g, '')
        .replace(/^(?:le|la|les|des|du)\s+|^l[’']/i, '');
      const intent = meetingIntent(correction.slice(0, scope?.index ?? correction.length))
        ?? (topic ? pendingIntent : undefined);
      dialog.canConfirm = Boolean(intent);
      if (intent) {
        pendingIntent = intent;
        pendingTopic = topic || undefined;
        reply = topic
          ? `${UNDERSTOOD_REQUEST[intent]} Je me concentre sur « ${topic} ». Tu confirmes ?`
          : `${UNDERSTOOD_REQUEST[intent]} Tu confirmes ?`;
      }
    }
    const messages: DialogMessage[] = [...dialog.messages, {role: 'user', text}, {role: 'james', text: reply}];
    dialog = {
      ...dialog,
      revision: dialog.revision + 1,
      messages: messages.slice(-MAX_DIALOG_MESSAGES),
    };
    publishDialog();
  }

  async function accept(segment: TranscriptSegment): Promise<void> {
    if (stopped || !segment.completed || segment.source === 'chat' || seen.has(segment.segment_id)) return;
    seen.add(segment.segment_id);
    if (seen.size > 256) seen.delete(seen.values().next().value!);
    const text = segment.text.trim();
    const normalized = fold(text).replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
    if (approval.test(normalized)) {
      if (state === 'confirming') await confirmRequest();
      else await speak();
      return;
    }
    if (refusal.test(normalized)) {
      if (state === 'confirming') dismissConfirmation('declined');
      else await closeWaitingTurn();
      return;
    }
    if (state === 'speaking') return;
    const addressed = address.exec(text);
    const request = addressed ? text.slice(addressed[0].length) : '';
    const intent = meetingIntent(request);
    // “Avec ça” is normal French. It is an alias only when the rest looks like a meeting request.
    const aliasRequest = addressed && /^avec /i.test(addressed[1]);
    const looksAddressed = addressed && (!aliasRequest || (
      /^(?:quel(?:le)?s?|qu.elles?|qu.est.ce|resume|recapitule|fais|donne|liste|dis|peux|tu peux)\b/.test(fold(request))
      && intent !== undefined
    ));
    const explicit = looksAddressed ? request : '';
    if (options.detectAddress && state === 'idle' && text.length >= 5) {
      candidates.push({text, prior: recentSpeech.slice(), explicit, intent, at: now()});
      recentSpeech.push(text.slice(0, MAX_REPLY_LENGTH));
      if (recentSpeech.length > 3) recentSpeech.shift();
      if (candidates.length > 3) {
        const earlier = candidates.shift()!;
        if (!earlier.explicit) remember(earlier.text);
      }
      await detect(options.detectAddress);
      return;
    }
    if (!explicit) remember(text);
    else await reformulate(explicit, intent);
  }

  return {
    accept,
    feedback,
    request(useCase: VoiceUseCase): Promise<void> {
      return requestConfirmation(UNDERSTOOD_REQUEST[useCase], useCase);
    },
    replyToChat(text: string): string | undefined {
      if (stopped) return;
      const command = /^(?:@james(?: ai agent)?(?:[,:]\s*|\s+)|james(?: ai agent)?\s*[,:]\s*)(.+)$/is.exec(text.trim());
      if (command?.[1].trim()) return prepareReply(meetingIntent(command[1]), context);
    },
    async stop() {
      stopped = true;
      candidates.length = 0;
      dismissConfirmation();
      dialog = undefined;
      options.onDialog?.(null);
      await closeWaitingTurn();
    },
  };
}
