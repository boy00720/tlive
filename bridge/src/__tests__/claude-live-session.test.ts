import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ClaudeLiveSession } from '../providers/claude-live-session.js';

// Mock only the SDK's query() so resume failures can be driven deterministically.
// ClaudeAdapter and claude-shared (isSessionNotFoundError) are exercised for real.
const h = vi.hoisted(() => {
  const calls: Array<{ options?: { resume?: string } }> = [];
  const ref: { impl: (args: any) => AsyncGenerator<any> } = {
    impl: async function* () { /* set per-test */ },
  };
  const query = (args: any) => {
    calls.push(args);
    const it = ref.impl(args);
    return Object.assign(it, {
      interrupt: () => {}, stopTask: () => {}, close: () => {}, setModel: () => {},
    });
  };
  return { calls, ref, query };
});

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: h.query }));

function makeSession(sessionId?: string): ClaudeLiveSession {
  return new ClaudeLiveSession({
    workingDirectory: '/tmp',
    sessionId,
    settingSources: [],
    pendingPerms: {} as any,
  });
}

async function collect(stream: ReadableStream<any>): Promise<any[]> {
  const reader = stream.getReader();
  const out: any[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    out.push(value);
  }
  return out;
}

describe('ClaudeLiveSession stale-resume self-heal', () => {
  beforeEach(() => {
    h.calls.length = 0;
    h.ref.impl = async function* () { /* reset */ };
  });

  it('restarts with a fresh session and replays the turn when the resume target is gone', async () => {
    h.ref.impl = async function* (args: any) {
      if (args?.options?.resume) {
        throw new Error(`No conversation found with session ID: ${args.options.resume}`);
      }
      yield { type: 'system', subtype: 'init', session_id: 'new-sess', model: 'claude-test' };
      yield { type: 'result', subtype: 'success', session_id: 'new-sess', is_error: false, usage: { input_tokens: 3, output_tokens: 4 } };
    };
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const session = makeSession('stale-id');
    const { stream } = session.startTurn('hello');
    const events = await collect(stream);

    // query() called twice: first with the stale resume, then with resume dropped.
    expect(h.calls).toHaveLength(2);
    expect(h.calls[0].options?.resume).toBe('stale-id');
    expect(h.calls[1].options?.resume).toBeUndefined();

    // The user gets a real result, not an empty error card.
    const result = events.find(e => e.kind === 'query_result');
    expect(result).toBeDefined();
    expect(result.sessionId).toBe('new-sess');
    expect(events.some(e => e.kind === 'error')).toBe(false);

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('restarting with new session'));
    warnSpy.mockRestore();
  });

  it('does NOT restart on a non-session-not-found error', async () => {
    h.ref.impl = async function* () {
      throw new Error('network boom');
    };

    const session = makeSession('some-id');
    const { stream } = session.startTurn('hi');
    const events = await collect(stream);

    expect(h.calls).toHaveLength(1); // no retry
    const err = events.find(e => e.kind === 'error');
    expect(err).toBeDefined();
    expect(err.message).toContain('network boom');
    expect(session.isAlive).toBe(false);
  });

  it('retries at most once when the fresh session also fails', async () => {
    h.ref.impl = async function* () {
      throw new Error('No conversation found with session ID: x');
    };

    const session = makeSession('stale-id');
    const { stream } = session.startTurn('hi');
    const events = await collect(stream);

    expect(h.calls).toHaveLength(2); // one retry only, then give up
    expect(events.some(e => e.kind === 'error')).toBe(true);
    expect(session.isAlive).toBe(false);
  });
});
