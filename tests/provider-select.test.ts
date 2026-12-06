import { DEFAULT_GEMINI_MODEL } from '../functions/_lib/providers/gemini';

// Both SDKs are replaced with fakes: no unit test may reach the network.
vi.mock('@google/genai/web', () => ({
  GoogleGenAI: class {
    caches = {
      create: async () => ({
        name: 'cachedContents/test',
        expireTime: new Date(Date.now() + 600_000).toISOString(),
      }),
    };
    models = {
      // Index mode's tool turns: this fake never asks for a page, so it goes straight to the
      // streaming answer below.
      generateContent: async () => ({ candidates: [{ content: { role: 'model', parts: [{ text: 'no tools needed' }] } }] }),
      generateContentStream: async () =>
        (async function* () {
          yield { text: 'gemini says hello' };
        })(),
    };
  },
}));

vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    // Both retrieval modes use the beta client. Index mode (the default) declares the
    // read_pages tool: a tool turn that asks for nothing, then the streamed answer. Cache mode
    // (ANTHROPIC_RETRIEVAL=cache) sends the whole corpus as documents, with no tools.
    beta = {
      messages: {
        create: async (params: any) => ({
          id: 'msg_1', type: 'message', role: 'assistant', model: params.model,
          content: [{ type: 'text', text: 'no pages needed' }], stop_reason: 'end_turn', stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
        }),
        stream: (params: any) => params.tools
          ? {
              async *[Symbol.asyncIterator]() {
                yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'claude says hello' } };
              },
              finalMessage: async () => ({ stop_reason: 'end_turn', model: params.model, content: [], usage: { input_tokens: 1, output_tokens: 1 } }),
              abort: () => {},
            }
          : {
              async *[Symbol.asyncIterator]() {
                yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'claude (cache mode) says hello' } };
              },
              finalMessage: async () => ({ stop_reason: 'end_turn', model: 'claude-sonnet-5', usage: { input_tokens: 1 } }),
              abort: () => {},
            },
      },
    };
  },
}));

const { onRequestPost } = await import('../functions/api/chat');

function fakeKV() {
  const store = new Map<string, string>();
  return {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => { store.set(key, value); },
  } as any;
}

function makeContext(env: Record<string, unknown>) {
  const request = new Request('https://example.com/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://example.com' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
  });
  return { request, env, params: {}, data: {}, waitUntil() {}, passThroughOnException() {}, next: async () => new Response() } as any;
}

async function events(res: Response): Promise<any[]> {
  const text = await res.text();
  return text.split('\n\n').filter(Boolean).map((l) => JSON.parse(l.replace(/^data: /, '')));
}

const base = { ANTHROPIC_API_KEY: 'a', GEMINI_API_KEY: 'g', DAILY_CAP: '50' };

describe('provider selection', () => {
  it('defaults to Gemini when LLM_PROVIDER is unset', async () => {
    const res = await onRequestPost(makeContext({ ...base, USAGE: fakeKV() }));
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/event-stream');
    const out = await events(res);
    expect(out[0]).toEqual({ type: 'text', text: 'gemini says hello' });
    expect(out.at(-1)).toEqual({ type: 'done', served_by: DEFAULT_GEMINI_MODEL });
  });

  it('honours GEMINI_MODEL', async () => {
    const res = await onRequestPost(makeContext({ ...base, USAGE: fakeKV(), LLM_PROVIDER: 'gemini', GEMINI_MODEL: 'gemini-3.8-flash-lite' }));
    const out = await events(res);
    expect(out.at(-1)).toEqual({ type: 'done', served_by: 'gemini-3.8-flash-lite' });
  });

  it('selects the Claude index provider on Haiku 5.5 when LLM_PROVIDER=anthropic', async () => {
    const res = await onRequestPost(makeContext({ ...base, USAGE: fakeKV(), LLM_PROVIDER: 'anthropic' }));
    expect(res.status).toBe(200);
    const out = await events(res);
    expect(out[0]).toEqual({ type: 'text', text: 'claude says hello' });
    expect(out.at(-1)).toEqual({ type: 'done', served_by: 'claude-haiku-5-5' });
  });

  it('honours ANTHROPIC_MODEL', async () => {
    const res = await onRequestPost(makeContext({ ...base, USAGE: fakeKV(), LLM_PROVIDER: 'anthropic', ANTHROPIC_MODEL: 'claude-sonnet-5-5' }));
    const out = await events(res);
    expect(out.at(-1)).toEqual({ type: 'done', served_by: 'claude-sonnet-5-5' });
  });

  it('ANTHROPIC_RETRIEVAL=cache selects the whole-corpus Claude provider', async () => {
    const res = await onRequestPost(makeContext({ ...base, USAGE: fakeKV(), LLM_PROVIDER: 'anthropic', ANTHROPIC_RETRIEVAL: 'cache' }));
    const out = await events(res);
    expect(out[0]).toEqual({ type: 'text', text: 'claude (cache mode) says hello' });
    expect(out.at(-1)).toEqual({ type: 'done', served_by: 'claude-sonnet-5' });
  });

  it('ignores case and surrounding whitespace in LLM_PROVIDER', async () => {
    const res = await onRequestPost(makeContext({ ...base, USAGE: fakeKV(), LLM_PROVIDER: ' Anthropic ' }));
    const out = await events(res);
    expect(out.at(-1)).toEqual({ type: 'done', served_by: 'claude-haiku-5-5' });
  });

  it('refuses an unknown LLM_PROVIDER with a 503 config error', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await onRequestPost(makeContext({ ...base, USAGE: fakeKV(), LLM_PROVIDER: 'bogus' }));
    expect(res.status).toBe(503);
    expect(res.headers.get('Content-Type')).toBe('application/json');
    const body: any = await res.json();
    expect(body.error).toContain('temporarily unavailable');
    expect(JSON.parse(spy.mock.calls[0][0] as string)).toMatchObject({
      event: 'chat_provider_misconfigured',
      provider: 'bogus',
      reason: 'unknown_provider',
    });
    spy.mockRestore();
  });

  it('refuses gemini with a 503 config error when GEMINI_API_KEY is missing, without an opaque 500', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await onRequestPost(makeContext({ ...base, GEMINI_API_KEY: '', USAGE: fakeKV(), LLM_PROVIDER: 'gemini' }));
    expect(res.status).toBe(503);
    expect(res.headers.get('Content-Type')).toBe('application/json');
    const body: any = await res.json();
    expect(body.error).toContain('not configured');
    const logged = JSON.parse(spy.mock.calls[0][0] as string);
    expect(logged).toEqual({ event: 'chat_provider_misconfigured', provider: 'gemini', reason: 'missing_key' }); // never a key field
    spy.mockRestore();
  });

  it('refuses anthropic with a 503 config error when ANTHROPIC_API_KEY is missing', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await onRequestPost(makeContext({ ...base, ANTHROPIC_API_KEY: '', USAGE: fakeKV(), LLM_PROVIDER: 'anthropic' }));
    expect(res.status).toBe(503);
    expect(res.headers.get('Content-Type')).toBe('application/json');
    const body: any = await res.json();
    expect(body.error).toContain('not configured');
    expect(JSON.parse(spy.mock.calls[0][0] as string)).toMatchObject({
      event: 'chat_provider_misconfigured',
      provider: 'anthropic',
      reason: 'missing_key',
    });
    spy.mockRestore();
  });

  it('treats a whitespace-only GEMINI_API_KEY as missing', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await onRequestPost(makeContext({ ...base, GEMINI_API_KEY: '   ', USAGE: fakeKV(), LLM_PROVIDER: 'gemini' }));
    expect(res.status).toBe(503);
    spy.mockRestore();
  });

  it('answers from the page map by default, and from the context cache when GEMINI_RETRIEVAL=cache', async () => {
    // Index mode is the default: the real corpus never goes to the model, so no cache is made.
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await events(await onRequestPost(makeContext({ ...base, USAGE: fakeKV() })));
    const indexLine = spy.mock.calls.map((c) => JSON.parse(c[0] as string)).find((l) => l.event === 'chat_index_mode');
    expect(indexLine).toBeTruthy();
    expect(indexLine.rounds).toBe(0);

    spy.mockClear();
    await events(await onRequestPost(makeContext({ ...base, USAGE: fakeKV(), GEMINI_RETRIEVAL: 'cache' })));
    const lines = spy.mock.calls.map((c) => JSON.parse(c[0] as string));
    expect(lines.find((l) => l.event === 'gemini_cache_created')).toBeTruthy();
    expect(lines.find((l) => l.event === 'chat_index_mode')).toBeUndefined();
    spy.mockRestore();
  });

  it('logs one cost line per request that carries no message content', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await events(await onRequestPost(makeContext({ ...base, USAGE: fakeKV() })));
    const cost = spy.mock.calls.map((c) => JSON.parse(c[0] as string)).find((l) => l.event === 'chat_index_mode');
    expect(cost).toBeTruthy();
    expect(cost.model).toBe(DEFAULT_GEMINI_MODEL);
    expect(cost.day_count).toBe(1);
    expect(JSON.stringify(cost)).not.toContain('hi');
    spy.mockRestore();

    // The same guarantee in cache mode, where the cost line carries the token usage.
    const spy2 = vi.spyOn(console, 'log').mockImplementation(() => {});
    await events(await onRequestPost(makeContext({ ...base, USAGE: fakeKV(), GEMINI_RETRIEVAL: 'cache' })));
    const cached = spy2.mock.calls.map((c) => JSON.parse(c[0] as string)).find((l) => 'usage' in l);
    expect(cached).toBeTruthy();
    expect(cached.model).toBe(DEFAULT_GEMINI_MODEL);
    expect(cached.day_count).toBe(1);
    expect(JSON.stringify(cached)).not.toContain('hi');
    spy2.mockRestore();
  });
});
