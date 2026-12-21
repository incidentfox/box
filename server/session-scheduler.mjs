export const DEFAULT_TIME_ZONE = 'America/Los_Angeles';
export const DEFAULT_CONTINUE_MESSAGE = 'This is an automated message. Continue. If done already, run the command `bash ~/stop.sh` to stop future automated continuation reminders and prevent going in a loop.';

const TERMINAL_STATES = new Set(['complete', 'blocked', 'needs_input', 'stopped', 'error']);
export const MAX_TASK_FINISHER_CONTINUATIONS = 3;
const CAP_REASON = `Stopped after ${MAX_TASK_FINISHER_CONTINUATIONS} automatic continuations`;

export function validTimeZone(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: value }).format(); return true; }
  catch { return false; }
}

function nonNegativeInt(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.round(number)) : fallback;
}

export function normalizeAutoContinue(raw = {}) {
  const enabled = raw.enabled !== false;
  const continuationCount = nonNegativeInt(raw.continuationCount);
  // An armed task that already sent its last allowed reminder is spent; a new user
  // message re-arms it with a fresh count.
  const capped = enabled && raw.armed === true && continuationCount >= MAX_TASK_FINISHER_CONTINUATIONS;
  const armed = enabled && raw.armed === true && !capped;
  const requestedState = capped ? 'stopped' : String(raw.state || '').trim();
  const state = armed
    ? (['watching', 'checking', 'continuing'].includes(requestedState) ? requestedState : 'watching')
    : (TERMINAL_STATES.has(requestedState) ? requestedState : 'ready');
  return {
    enabled,
    armed,
    state,
    reason: capped ? CAP_REASON : String(raw.reason || '').trim().slice(0, 300),
    timeZone: validTimeZone(raw.timeZone) ? raw.timeZone : DEFAULT_TIME_ZONE,
    continuationCount,
    consecutiveFailureCount: nonNegativeInt(raw.consecutiveFailureCount),
    failoverModel: typeof raw.failoverModel === 'string' && raw.failoverModel ? raw.failoverModel : null,
    message: DEFAULT_CONTINUE_MESSAGE,
    taskStartedAt: Math.max(0, Number(raw.taskStartedAt) || 0),
    lastActivityAt: Math.max(0, Number(raw.lastActivityAt) || 0),
    lastCheckedAt: Math.max(0, Number(raw.lastCheckedAt) || 0),
    lastEnqueuedAt: Math.max(0, Number(raw.lastEnqueuedAt) || 0),
  };
}

// Auto-continue serves only a top-level chat a person drives in Box. A session that
// another agent or an automation owns gets the reason it never arms.
export function taskFinisherIneligibleReason({ parentId = null, codexSource = null, forkedFromId = '', automated = false } = {}) {
  if (parentId) return 'Off for child threads';
  if (codexSource && typeof codexSource === 'object' && codexSource.subagent) return 'Off for Codex subagent threads';
  if (forkedFromId) return 'Off for forked threads';
  if (automated) return 'Off for automated sessions';
  return '';
}

export function armTaskFinisher(policy = {}, now = new Date(), ineligibleReason = '') {
  const normalized = normalizeAutoContinue(policy);
  if (!normalized.enabled) return normalized;
  if (ineligibleReason) return stopTaskFinisher(normalized, 'stopped', ineligibleReason, now);
  const at = now.getTime();
  return {
    ...normalized,
    armed: true,
    state: 'watching',
    reason: 'Watching this task until it is finished',
    continuationCount: 0,
    consecutiveFailureCount: 0,
    failoverModel: null,
    taskStartedAt: at,
    lastActivityAt: at,
    lastCheckedAt: 0,
    lastEnqueuedAt: 0,
  };
}

export function noteTaskFinisherActivity(policy = {}, now = new Date()) {
  const normalized = normalizeAutoContinue(policy);
  if (!normalized.armed) return normalized;
  return {
    ...normalized,
    state: 'watching',
    reason: 'Waiting to verify the latest response',
    lastActivityAt: now.getTime(),
  };
}

export function stopTaskFinisher(policy = {}, state = 'stopped', reason = '', now = new Date()) {
  const normalized = normalizeAutoContinue(policy);
  const terminalState = TERMINAL_STATES.has(state) ? state : 'stopped';
  return {
    ...normalized,
    armed: false,
    state: terminalState,
    reason: String(reason || '').trim().slice(0, 300),
    lastCheckedAt: now.getTime(),
  };
}

export function taskFinisherStopRequested(text) {
  return String(text || '').split(/\r?\n/).some((line) => line.trim() === '/stop');
}

export function shouldRunTaskFinisher({ policy, now = new Date(), busy = false } = {}) {
  const normalized = normalizeAutoContinue(policy);
  if (!normalized.enabled || !normalized.armed || busy || normalized.state === 'continuing') return { due: false, policy: normalized };
  return { due: true, policy: normalized };
}

const CONTINUATION_FALLBACK_MODEL = 'gpt-5.6-sol';

// Called when a taskFinisherContinuation turn errors out. Increments the failure counter;
// on the first failure degrades to gpt-5.6-sol for the next attempt, on the second stops
// the reminder entirely so a stuck model doesn't burn tokens in an infinite loop.
export function recordTaskFinisherFailure(policy = {}, now = new Date()) {
  const normalized = normalizeAutoContinue(policy);
  if (!normalized.armed) return normalized;
  const newCount = normalized.consecutiveFailureCount + 1;
  if (newCount >= 2) {
    return stopTaskFinisher(
      { ...normalized, consecutiveFailureCount: newCount },
      'error',
      'Auto-continuation stopped after repeated errors',
      now,
    );
  }
  return {
    ...normalized,
    consecutiveFailureCount: newCount,
    failoverModel: CONTINUATION_FALLBACK_MODEL,
    state: 'watching',
    reason: `Continuation failed — retrying once with ${CONTINUATION_FALLBACK_MODEL}`,
  };
}

// Reset the failure counter after a successful continuation turn.
export function clearTaskFinisherFailureCount(policy = {}) {
  const normalized = normalizeAutoContinue(policy);
  return { ...normalized, consecutiveFailureCount: 0, failoverModel: null };
}

export function dueWakeups(wakeups = [], now = new Date()) {
  const nowMs = now.getTime();
  return wakeups.filter((wake) => !wake.firedAt && Number.isFinite(Date.parse(wake.at)) && Date.parse(wake.at) <= nowMs);
}

// Account exhaustion needs a top-up or a usage reset; switching models cannot
// repair it. Keep ordinary request rate limits on the existing retry path.
export function usageLimitExhausted(error) {
  const text = typeof error === 'string' ? error : JSON.stringify(error || '');
  return /\b(?:insufficient_quota|usage_limit_reached|credit_balance_exhausted|billing_hard_limit_reached)\b/i.test(text)
    || /\b(?:hit|reached|exceeded)\s+(?:your\s+|the\s+)?(?:(?:\d+[- ]hour|weekly|daily|session)\s+|(?:usage|credit|billing|spending)\s+)?limit\b/i.test(text)
    || /\bexceeded\s+(?:your\s+)?current\s+quota\b/i.test(text)
    || /\b(?:out of|insufficient|not enough)\s+(?:(?:remaining|usage)\s+)?credits?\b/i.test(text)
    || /\b(?:usage|credits?)\s+(?:balance\s+)?(?:is\s+|are\s+|has been\s+)?(?:exhausted|depleted)\b/i.test(text);
}
