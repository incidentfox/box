import assert from 'node:assert/strict';
import {
  armTaskFinisher, clearTaskFinisherFailureCount, usageLimitExhausted, DEFAULT_CONTINUE_MESSAGE, dueWakeups, normalizeAutoContinue,
  noteTaskFinisherActivity, recordTaskFinisherFailure, shouldRunTaskFinisher, stopTaskFinisher,
  taskFinisherIneligibleReason, taskFinisherStopRequested,
} from './session-scheduler.mjs';

const now = new Date('2026-08-29T12:00:00Z');
const defaults = normalizeAutoContinue({});
assert.equal(defaults.enabled, true, 'task finisher is enabled by default');
assert.equal(defaults.armed, false, 'old idle sessions are not revived');
assert.equal(defaults.message, DEFAULT_CONTINUE_MESSAGE);
assert.equal(defaults.delayMinutes, undefined, 'there is no idle delay setting');
assert.equal(DEFAULT_CONTINUE_MESSAGE, 'This is an automated message. Continue. If done already, run the command `bash ~/stop.sh` to stop future automated continuation reminders and prevent going in a loop.');
assert.equal(taskFinisherStopRequested('/stop'), true);
assert.equal(taskFinisherStopRequested('Done.\n\n/stop'), true);
assert.equal(taskFinisherStopRequested(DEFAULT_CONTINUE_MESSAGE), false);
assert.equal(taskFinisherStopRequested('/stopping'), false);

const armed = armTaskFinisher(defaults, now);
assert.equal(armed.armed, true);
assert.equal(armed.continuationCount, 0);
assert.equal(shouldRunTaskFinisher({ policy: armed, now }).due, true, 'continuation is sent immediately');
assert.equal(shouldRunTaskFinisher({ policy: armed, now: new Date('2026-08-29T12:04:00Z'), busy: true }).due, false);

const active = noteTaskFinisherActivity({ ...armed, continuationCount: 2 }, new Date('2026-08-29T12:05:00Z'));
assert.equal(active.lastActivityAt, Date.parse('2026-08-29T12:05:00Z'));
assert.equal(shouldRunTaskFinisher({ policy: active, now: new Date('2026-08-29T12:05:00Z') }).due, true, 'a third continuation is still allowed');

// Rule: at most 3 continuations per armed task, then a visible stop.
const spent = { ...armed, state: 'continuing', continuationCount: 3 };
assert.equal(shouldRunTaskFinisher({ policy: { ...spent, state: 'watching' }, now }).due, false, 'no fourth continuation');
assert.equal(normalizeAutoContinue(spent).armed, false, 'a task that sent 3 continuations is disarmed');
assert.equal(normalizeAutoContinue(spent).state, 'stopped', 'the UI shows the cap as Stopped');
assert.equal(normalizeAutoContinue(spent).reason, 'Stopped after 3 automatic continuations');
assert.equal(normalizeAutoContinue({ ...armed, continuationCount: 10_000 }).armed, false, 'legacy runaway counts stop at once');
assert.equal(noteTaskFinisherActivity(spent, now).armed, false, 'activity after the cap does not revive the task');
const rearmedAfterCap = armTaskFinisher(normalizeAutoContinue(spent), now);
assert.equal(rearmedAfterCap.armed, true, 'a new user message re-arms after the cap');
assert.equal(rearmedAfterCap.continuationCount, 0, 'a re-armed task gets a fresh count');

// Rule: only a top-level chat a person drives in Box arms auto-continue.
assert.equal(taskFinisherIneligibleReason({}), '', 'a top-level human chat is eligible');
assert.equal(taskFinisherIneligibleReason({ codexSource: 'exec' }), '', 'Box runs Codex through exec, so exec alone is not automation');
for (const [label, shape] of [
  ['Box child or fork thread', { parentId: 'parent-thread' }],
  ['Codex subagent thread', { codexSource: { subagent: { thread_spawn: { parent_thread_id: 'parent-thread', depth: 1 } } } }],
  ['Codex review subagent', { codexSource: { subagent: 'review' } }],
  ['Codex forked thread', { codexSource: 'exec', forkedFromId: 'parent-thread' }],
  ['automated session', { automated: true }],
]) {
  const reason = taskFinisherIneligibleReason(shape);
  assert.ok(reason, `${label} is ineligible`);
  const refused = armTaskFinisher(defaults, now, reason);
  assert.equal(refused.armed, false, `${label} never arms`);
  assert.equal(refused.state, 'stopped', `${label} shows a stopped state`);
  assert.equal(refused.reason, reason, `${label} shows why`);
  assert.equal(refused.enabled, true, `${label} keeps the per-session toggle value`);
}

const stopped = stopTaskFinisher(armed, 'complete', 'Requested result delivered', now);
assert.equal(stopped.armed, false);
assert.equal(stopped.state, 'complete');
assert.equal(stopped.reason, 'Requested result delivered');

const stoppedByCommand = stopTaskFinisher(armed, 'stopped', 'Stopped by /stop', now);
assert.equal(stoppedByCommand.enabled, true, '/stop leaves the task finisher toggle enabled');
assert.equal(stoppedByCommand.armed, false, '/stop disarms the current task');
assert.equal(armTaskFinisher(stoppedByCommand, now).armed, true, 'the next user message can re-arm it');

const disabled = stopTaskFinisher({ ...armed, enabled: false }, 'disabled', 'Disabled', now);
assert.equal(armTaskFinisher(disabled, now).armed, false, 'the next user message cannot re-arm a disabled task finisher');

const legacy = normalizeAutoContinue({ enabled: true, start: '05:00', end: '17:00', maxPerWindow: 240 });
assert.equal(legacy.armed, false, 'legacy nonstop policies remain dormant until a new task');
assert.equal(legacy.maxContinuations, undefined, 'legacy continuation limits are ignored');

const customized = normalizeAutoContinue({ message: 'A verbose old prompt' });
assert.equal(customized.message, DEFAULT_CONTINUE_MESSAGE, 'the continuation message is fixed and concise');

const wakeups = [
  { id: 'past', at: '2026-08-29T11:00:00Z' },
  { id: 'future', at: '2026-08-30T11:00:00Z' },
  { id: 'fired', at: '2026-08-29T10:00:00Z', firedAt: '2026-08-29T10:00:01Z' },
];
assert.deepEqual(dueWakeups(wakeups, now).map((wake) => wake.id), ['past']);

// failure tracking
assert.equal(normalizeAutoContinue({}).consecutiveFailureCount, 0, 'default failure count');
assert.equal(normalizeAutoContinue({}).failoverModel, null, 'default failoverModel');

const after1Failure = recordTaskFinisherFailure(armed, now);
assert.equal(after1Failure.armed, true, 'still armed after first error');
assert.equal(after1Failure.consecutiveFailureCount, 1, 'failure count incremented');
assert.equal(after1Failure.failoverModel, 'gpt-5.6-sol', 'degrades to gpt-5.6-sol on first error');

const after2Failures = recordTaskFinisherFailure(after1Failure, now);
assert.equal(after2Failures.armed, false, 'stops after second error');
assert.equal(after2Failures.state, 'error', 'terminal state is error');
assert.equal(after2Failures.consecutiveFailureCount, 2, 'records the terminal failure count');

const rearmedAfterFailure = armTaskFinisher(after2Failures, now);
assert.equal(rearmedAfterFailure.armed, true, 'a new task can re-arm after repeated errors');
assert.equal(rearmedAfterFailure.consecutiveFailureCount, 0, 'a new task gets a fresh failure budget');
assert.equal(rearmedAfterFailure.failoverModel, null, 'a new task starts on the selected model');

const cleared = clearTaskFinisherFailureCount(after1Failure);
assert.equal(cleared.consecutiveFailureCount, 0, 'failure count reset');
assert.equal(cleared.failoverModel, null, 'failoverModel cleared');
assert.equal(cleared.armed, true, 'remains armed after reset');

const failureOnStopped = recordTaskFinisherFailure(stopped, now);
assert.equal(failureOnStopped.armed, false, 'failure on unarmed policy leaves it unarmed');
assert.equal(failureOnStopped.consecutiveFailureCount, 0, 'count unchanged on unarmed');


for (const error of [
  "You've hit your usage limit. Try again later.",
  'You have reached your usage limit', 'You exceeded your billing limit',
  'You exceeded your current quota, please check your plan and billing details',
  "You've hit your 5-hour limit · resets 12:30am (UTC) · out of usage credits",
  "You've hit your weekly limit · resets Friday", 'Usage depleted',
  'Out of credits', 'Insufficient credits', 'Credit balance exhausted',
  { error: { code: 'insufficient_quota', message: 'Check your plan' } },
  'usage_limit_reached', 'billing_hard_limit_reached',
]) assert.equal(usageLimitExhausted(error), true, JSON.stringify(error));
for (const error of ['', null, '429 Too many requests', 'rate_limit_exceeded',
  'Request timed out', 'model_not_found', 'You are approaching your usage limit',
]) assert.equal(usageLimitExhausted(error), false, JSON.stringify(error));

console.log('session scheduler ok');
