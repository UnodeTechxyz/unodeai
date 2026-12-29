import { describe, expect, it, vi } from 'vitest';
import { ReviewAttemptError } from '../../backend/CodexReview';
import { APPROVAL_REVIEW_PROMPT, attemptApprovalReview, fitApprovalReviewTranscript, parseApprovalReviewReply, reviewApproval,
  type ApprovalReviewRequest } from '../ApprovalReview';

function request(): ApprovalReviewRequest {
  return {
    proposal: { command: 'gh auth status', cwd: '/project' },
    agentReason: 'Check credential status.',
    facts: { sandbox: 'workspace' },
    currentRequestId: 'task',
    taskMessages: [
      { requestId: 'task', at: 2, text: 'password="synthetic two words". Check the status only.' },
      { requestId: 'earlier', at: 1, text: 'Use the repository I named.' },
      { requestId: 'task', at: 2, text: 'Please continue.' },
    ],
    signal: new AbortController().signal,
    current: () => true,
    chooseManually: () => undefined,
  };
}

describe('approval reviewer', () => {
  it('fits the selected context window by condensing oldest history before corrections or the current request', () => {
    const older = { requestId: 'old', at: 1, text: 'older context '.repeat(2_000) };
    const correction = { requestId: 'old', at: 2, text: 'Stay on the local branch.', correction: true };
    const recent = { requestId: 'recent', at: 3, text: 'Read the project file.' };
    const current = { requestId: 'current', at: 4, text: '继续' };
    const transcript = JSON.stringify({ currentRequestId: 'current', taskMessages: [older, correction, recent, current] });
    expect(fitApprovalReviewTranscript(transcript, 20_000)).toBe(transcript);
    expect(JSON.parse(fitApprovalReviewTranscript(transcript, 2_000)!)).toMatchObject({
      olderTaskMessagesOmitted: true, taskMessages: [correction, recent, current],
    });
    expect(fitApprovalReviewTranscript(transcript, 2)).toBeUndefined();
  });
  it('reviews ordinary credential use and sends ordered user wording with secret values removed', async () => {
    const pending = request();
    const send = vi.fn<Parameters<typeof reviewApproval>[1]>().mockResolvedValue('{"decision":"allow"}');
    await expect(reviewApproval(pending, send)).resolves.toEqual({ decision: 'allow' });
    const [call] = send.mock.calls[0];
    expect(call.systemPrompt).toBe(APPROVAL_REVIEW_PROMPT);
    expect(call.systemPrompt).toContain('A one-time permission');
    expect(call.systemPrompt).toContain('belonged to another job or was already used');
    expect(call.systemPrompt).toContain('Allow actions covered by the request when no known effect goes against it.');
    expect(call.systemPrompt).toContain('An unread script, running outside the sandbox, or an unspecified technical detail alone is no reason to return an action.');
    expect(call.systemPrompt).toContain('Return to the agent only with advice that changes a real effect the person did not ask for.');
    expect(call.systemPrompt).toContain('Do not suggest steps the host facts show already happened.');
    const payload = JSON.parse(call.transcript);
    expect(payload).toEqual({
      proposal: pending.proposal, facts: pending.facts, agentReason: pending.agentReason,
      currentRequestId: 'task',
      taskMessages: [
        pending.taskMessages[1],
        { requestId: 'task', at: 2, text: 'password=[redacted]. Check the status only.' },
        pending.taskMessages[2],
      ],
    });
    expect(pending.taskMessages[0].text).toContain('synthetic two words');
  });

  it('takes the local path without sending a proposal containing the same literal secret', async () => {
    const pending = request();
    pending.proposal = { command: 'PASSWORD="synthetic two words" npm test' };
    const send = vi.fn();
    await expect(reviewApproval(pending, send)).resolves.toMatchObject({ decision: 'ask' });
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ['node scripts/seed.js --password hunter2pass', false],
    ['tool --token "synthetic value"', false],
    ['tool --password $VAR', true],
    ['tool --password "$DB_PASSWORD"', true],
    ["tool --password='${DB_PASSWORD}'", true],
    ['tool --password "$env:DB_PASSWORD"', true],
    ['tool --password=%DB_PASSWORD%', true],
    ['tool --password "!DB_PASSWORD!"', true],
    ['tool --password "$DB_PASSWORD"-literal', false],
    ['tool --password-stdin', true],
    ['tool --password=${DB_PASSWORD}', true],
    ['tool --token=$NPM_TOKEN', true],
    ['curl -H "Authorization: Bearer $GITHUB_TOKEN"', true],
    ['cat docs/password-policy.md', true],
    ['gh auth status', true],
  ])('checks literal values before outbound review of %s', async (command, sends) => {
    const pending = { ...request(), proposal: { command } };
    const send = vi.fn<Parameters<typeof reviewApproval>[1]>().mockResolvedValue('{"decision":"allow"}');
    expect((await reviewApproval(pending, send))?.decision).toBe(sends ? 'allow' : 'ask');
    expect(send).toHaveBeenCalledTimes(sends ? 1 : 0);
  });

  it('withholds an allow when a later correction makes its snapshot stale', async () => {
    const pending = request();
    let current = true;
    pending.current = () => current;
    const verdict = await reviewApproval(pending, async () => {
      current = false;
      return '{"decision":"allow"}';
    });
    expect(verdict).toBeUndefined();
  });

  it('parses plain advice and questions, rejects ambiguous replies, and redacts advice', () => {
    expect(parseApprovalReviewReply('{"advice":"Use a local file.","decision":"return-to-agent"}'))
      .toEqual({ decision: 'return-to-agent', advice: 'Use a local file.' });
    expect(parseApprovalReviewReply('{"decision":"ask","reason":"token=synthetic"}'))
      .toEqual({ decision: 'ask', reason: 'token=[redacted]' });
    for (const reply of [
      'allow', '{"decision":"allow","decision":"ask"}', '{"decision":"allow","x":"y"}',
      '{"decision":"return-to-agent","advice":" "}', '{"decision":"allow"} trailing text',
    ]) expect(() => parseApprovalReviewReply(reply)).toThrow('Invalid approval reviewer reply');
  });

  it('accepts the explicit no-project-delete verdict only for unavailable project Git facts', async () => {
    const reply = async () => '{"decision":"allow-no-project-delete"}';
    const pending = request();
    const check = (deleteReview: object) => reviewApproval({ ...pending, facts: { deleteReview } }, reply);
    await expect(check({ kind: 'project', git: 'unknown' })).resolves.toEqual({ decision: 'allow', noProjectDelete: true });
    await expect(check({ kind: 'project', git: { pathCount: 2 } })).rejects.toThrow('Invalid approval reviewer reply');
    await expect(check({ kind: 'unknown' })).rejects.toThrow('Invalid approval reviewer reply');
  });

  it('retries a failed reviewer, then uses the human path when it cannot finish', async () => {
    const review = vi.fn().mockRejectedValue(new Error('unavailable'));
    await expect(attemptApprovalReview(request(), review, Date.now() + 60_000)).resolves.toMatchObject({ decision: 'ask' });
    expect(review).toHaveBeenCalledTimes(2);
  });

  it('explains what to check when both reviewer processes exit with an error', async () => {
    const error = new ReviewAttemptError('exit-code', 1);
    const review = vi.fn().mockRejectedValue(error);
    await expect(attemptApprovalReview(request(), review, Date.now() + 60_000)).resolves.toEqual({
      decision: 'ask',
      reason: 'The AI check stopped before answering, so this one is yours to decide. If this keeps happening, check that Claude Code or Codex is signed in.',
    });
    expect(review).toHaveBeenNthCalledWith(2, expect.anything(), error);
  });
});
