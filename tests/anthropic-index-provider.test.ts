import {
  ANSWER_MAX_TOKENS,
  ANSWER_NOW,
  ANTHROPIC_EFFORT,
  DEFAULT_ANTHROPIC_MODEL,
  EMPTY_ANSWER_TEXT,
  FALLBACK_BETA,
  MAX_REPLAYED_PAGES,
  READ_PAGES_TOOL,
  REPLAY_TOOL_ID_PREFIX,
  TOOL_TURN_MAX_TOKENS,
  createAnthropicIndexProvider,
  replayHistory,
  resolveModels,
  supportsFallbacks,
} from '../functions/_lib/providers/anthropic-index';
import { corpusByPath } from '../functions/_lib/gemini-corpus';
import type { AnthropicIndexClient } from '../functions/_lib/providers/anthropic-index';
import { INDEX_PREAMBLE, MAX_PAGES_PER_CALL, MAX_PAGES_PER_QUESTION, MAX_TOOL_ROUNDS, NO_SUCH_PAGE, PAGE_BUDGET_REACHED, todayLine } from '../functions/_lib/read-pages';
import { SYSTEM_PROMPT } from '../functions/_lib/chat';
import type { ClientMessage } from '../functions/_lib/chat';
import { renderIndex } from '../functions/_lib/index-types';
import type { IndexEntry } from '../functions/_lib/index-types';
import type { CorpusDoc } from '../functions/_lib/corpus-types';
import { REFUSAL_TEXT } from '../functions/_lib/sse';
import type { ProviderEvent } from '../functions/_lib/sse';

const corpus: CorpusDoc[] = [
  { title: 'Refund Policy', url: 'https://www.wssl.org/registration/refund-policy/', text: 'No refunds after week 3.' },
  { title: 'Contact', url: 'https://www.wssl.org/about/contact/', text: 'Email the registrar.' },
];
const index: IndexEntry[] = [
  { title: 'Refund Policy', url: corpus[0].url, section: 'registration', summary: 'How refunds work.', headings: ['Deadlines'] },
  { title: 'Contact', url: corpus[1].url, section: 'about', summary: 'Who to email.', headings: [] },
];
const history = [{ role: 'user' as const, content: 'How do refunds work?' }];
/** 02:00 UTC on the 11th is still the evening of the 10th in New York. */
const NOW = new Date('2026-12-11T02:00:00Z');
/** The system message appended to the answer-model turn. */
const nudge = { role: 'system', content: ANSWER_NOW };

/** Eight pages, so the per-call and per-question caps can actually bite. */
const manyCorpus: CorpusDoc[] = Array.from({ length: 8 }, (_, i) => ({
  title: `Page ${i + 1}`, url: `https://www.wssl.org/programs/p${i + 1}/`, text: `Body ${i + 1}`,
}));
const manyIndex: IndexEntry[] = manyCorpus.map((d) => ({ title: d.title, url: d.url, section: 'programs', summary: d.text, headings: [] }));
const manyUrls = manyCorpus.map((d) => d.url);

const usage = (input = 100, output = 10, cached = 0) => ({
  input_tokens: input, output_tokens: output, cache_creation_input_tokens: 0, cache_read_input_tokens: cached,
});

/** A model turn with no tool call, shaped like `Anthropic.Message`. */
const textResponse = (text = 'Answering directly.', extra: Record<string, unknown> = {}) => ({
  id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-haiku-5-5',
  content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage: usage(), ...extra,
});

/** A model turn asking for pages — with a thinking block in front, as Haiku sends them. */
const toolResponse = (urls: unknown, opts: { id?: string; name?: string; stop?: string } = {}) => ({
  ...textResponse(''),
  content: [
    { type: 'thinking', thinking: '', signature: 'sig-1' },
    { type: 'tool_use', id: opts.id ?? 'toolu_1', name: opts.name ?? 'read_pages', input: { urls } },
  ],
  stop_reason: opts.stop ?? 'tool_use',
});

const textDelta = (text: string) => ({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });

interface FakeOpts {
  /** Responses returned by successive `messages.create` calls (tool turns). */
  responses?: any[];
  /** Events yielded by the final `messages.stream` call. */
  events?: any[];
  /** What `finalMessage()` resolves to. */
  final?: any;
  /** Per-call overrides for successive `messages.stream` calls; falls back to `events`/`final`. */
  streams?: { events?: any[]; final?: any }[];
}

function fakeClient(opts: FakeOpts = {}) {
  const createCalls: any[] = [];
  const streamCalls: any[] = [];
  let aborted = false;
  let n = 0;
  const events = opts.events ?? [textDelta('Refunds close after week 3. See [Refund Policy](https://www.wssl.org/registration/refund-policy/).')];
  const client: AnthropicIndexClient & { createCalls: any[]; streamCalls: any[]; readonly aborted: boolean } = {
    createCalls,
    streamCalls,
    get aborted() { return aborted; },
    beta: { messages: {
      create: async (params: any, options?: any) => {
        createCalls.push({ params, options });
        const r = opts.responses?.[n++];
        if (r instanceof Error) throw r;
        return r ?? textResponse();
      },
      stream: (params: any, options?: any) => {
        const s = opts.streams?.[streamCalls.length] ?? {};
        streamCalls.push({ params, options });
        const evs = s.events ?? events;
        return {
          async *[Symbol.asyncIterator]() { for (const e of evs) yield e; },
          finalMessage: async () => s.final ?? opts.final ?? textResponse('', { usage: usage(200, 40, 150) }),
          abort: () => { aborted = true; },
        } as any;
      },
    } },
  };
  return client;
}

function fakeKV() {
  const store = new Map<string, string>();
  return { get: async (k: string) => store.get(k) ?? null, put: async (k: string, v: string) => { store.set(k, v); } } as any;
}

async function run(
  client: AnthropicIndexClient,
  opts: { corpus?: CorpusDoc[]; index?: IndexEntry[]; env?: Record<string, string>; history?: ClientMessage[] } = {},
) {
  const logs: Record<string, unknown>[] = [];
  const provider = createAnthropicIndexProvider({ ANTHROPIC_API_KEY: 'k', ...(opts.env ?? {}) }, opts.index ?? index, () => client);
  const stream = provider.stream(opts.history ?? history, opts.corpus ?? corpus, { kv: fakeKV(), log: (l) => logs.push(l), now: NOW });
  const events: ProviderEvent[] = [];
  for await (const e of stream.events) events.push(e);
  return { provider, stream, events, logs };
}

describe('Claude index mode: request shape', () => {
  it('sends the cached page-map system prompt, the read_pages tool and low effort, with no thinking override', async () => {
    const client = fakeClient();
    await run(client);
    expect(client.createCalls).toHaveLength(1);
    const { params, options } = client.createCalls[0];
    expect(params.model).toBe(DEFAULT_ANTHROPIC_MODEL);
    expect(params.max_tokens).toBe(TOOL_TURN_MAX_TOKENS);
    expect(params.system).toEqual([{
      type: 'text',
      text: `${SYSTEM_PROMPT}\n\n${INDEX_PREAMBLE}\n\n${renderIndex(index)}`,
      cache_control: { type: 'ephemeral', ttl: '1h' },
    }, { type: 'text', text: todayLine(NOW) }]);
    expect(params.tools).toEqual([READ_PAGES_TOOL]);
    expect(READ_PAGES_TOOL.input_schema).toMatchObject({ type: 'object', required: ['urls'], additionalProperties: false });
    expect(params.output_config).toEqual({ effort: ANTHROPIC_EFFORT });
    expect(params).not.toHaveProperty('thinking');
    expect(params).not.toHaveProperty('tool_choice');
    expect(params.messages).toEqual([{ role: 'user', content: 'How do refunds work?' }]);
    expect(options.signal).toBeInstanceOf(AbortSignal);
  });

  it("tells the model today's date in New York, after the cached block", async () => {
    const client = fakeClient();
    await run(client);
    const { system } = client.createCalls[0].params;
    expect(system[1].text).toContain('Today is Thursday, December 10, 2026 in New York.');
    expect(system[1]).not.toHaveProperty('cache_control');
  });

  it('streams the answer with the tool declared but switched off, and its own output budget', async () => {
    const client = fakeClient();
    await run(client);
    expect(client.streamCalls).toHaveLength(1);
    const { params } = client.streamCalls[0];
    expect(params.max_tokens).toBe(ANSWER_MAX_TOKENS);
    expect(params.tool_choice).toEqual({ type: 'none' });
    expect(params.tools).toEqual([READ_PAGES_TOOL]);
    expect(params.system).toEqual(client.createCalls[0].params.system);
  });

  it('honours ANTHROPIC_MODEL', async () => {
    const client = fakeClient();
    await run(client, { env: { ANTHROPIC_MODEL: ' claude-sonnet-5-5 ' } });
    expect(client.createCalls[0].params.model).toBe('claude-sonnet-5-5');
  });

  it('with no answer model set, answers on the search model at low effort with no fallbacks', async () => {
    const client = fakeClient();
    await run(client);
    const { params } = client.streamCalls[0];
    expect(params.model).toBe(DEFAULT_ANTHROPIC_MODEL);
    expect(params.output_config).toEqual({ effort: 'low' });
    expect(params).not.toHaveProperty('fallbacks');
    expect(params).not.toHaveProperty('betas');
  });

  it('searches with ANTHROPIC_MODEL and answers with ANTHROPIC_ANSWER_MODEL at ANTHROPIC_ANSWER_EFFORT, with refusal fallbacks', async () => {
    const client = fakeClient({ responses: [toolResponse([corpus[0].url]), textResponse()] });
    const { logs } = await run(client, { env: { ANTHROPIC_ANSWER_MODEL: 'claude-sonnet-5-5', ANTHROPIC_ANSWER_EFFORT: 'Medium' } });
    expect(client.createCalls.map((c) => c.params.model)).toEqual([DEFAULT_ANTHROPIC_MODEL, DEFAULT_ANTHROPIC_MODEL]);
    expect(client.createCalls.every((c) => c.params.output_config.effort === 'low')).toBe(true);
    const { params } = client.streamCalls[0];
    expect(params.model).toBe('claude-sonnet-5-5');
    expect(params.output_config).toEqual({ effort: 'medium' });
    expect(params.betas).toEqual([FALLBACK_BETA]);
    expect(params.fallbacks).toBe('default');
    // The answer model sees the search model's tool round, page text included, then the nudge.
    expect(params.messages).toEqual([...client.createCalls[1].params.messages, nudge]);
    expect(logs[0]).toMatchObject({ search_model: DEFAULT_ANTHROPIC_MODEL, answer_model: 'claude-sonnet-5-5' });
  });

  it('ignores an unknown ANTHROPIC_ANSWER_EFFORT', () => {
    expect(resolveModels({ ANTHROPIC_API_KEY: 'k', ANTHROPIC_ANSWER_EFFORT: 'max' }).answerEffort).toBe('low');
    expect(supportsFallbacks('claude-haiku-5-5')).toBe(false);
    expect(supportsFallbacks('claude-sonnet-5-5')).toBe(true);
  });
});

describe('Claude index mode: earlier answers keep their pages', () => {
  const twoTurns: ClientMessage[] = [
    { role: 'user', content: 'Can girls play on boys teams?' },
    { role: 'assistant', content: 'Yes.', sources: [corpus[1].url, 'https://www.wssl.org/nope/'] },
    { role: 'user', content: 'How do refunds work?' },
  ];

  it('replays the pages an earlier answer cited as the read_pages round in front of it', async () => {
    const client = fakeClient();
    const { logs } = await run(client, { history: twoTurns });
    const id = `${REPLAY_TOOL_ID_PREFIX}1`;
    expect(client.createCalls[0].params.messages).toEqual([
      { role: 'user', content: 'Can girls play on boys teams?' },
      { role: 'assistant', content: [{ type: 'tool_use', id, name: 'read_pages', input: { urls: [corpus[1].url] } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: JSON.stringify({ pages: [{ url: corpus[1].url, title: 'Contact', text: 'Email the registrar.' }] }) }] },
      { role: 'assistant', content: 'Yes.' },
      { role: 'user', content: 'How do refunds work?' },
    ]);
    expect(logs[0]).toMatchObject({ replayed_pages: 1, pages_read: 0 });
  });

  it('a replayed page asked for again costs no budget and is cited', async () => {
    const client = fakeClient({ responses: [toolResponse([corpus[1].url]), textResponse()], events: [textDelta('Email them.')] });
    const { events, logs } = await run(client, { history: twoTurns });
    expect(events.filter((e) => e.type === 'citation')).toEqual([{ type: 'citation', title: 'Contact', url: corpus[1].url, quote: '' }]);
    expect(logs[0]).toMatchObject({ pages_read: 1 });
  });

  it('shows each page once, newest answers first, up to MAX_REPLAYED_PAGES', () => {
    const many: ClientMessage[] = [
      { role: 'user', content: 'q1' },
      { role: 'assistant', content: 'a1', sources: manyUrls.slice(0, 6) },
      { role: 'user', content: 'q2' },
      { role: 'assistant', content: 'a2', sources: manyUrls.slice(4, 8) },
      { role: 'user', content: 'q3' },
    ];
    const byPath = corpusByPath(manyCorpus);
    const replayed = new Map();
    const out = replayHistory(many, byPath, replayed);
    const urlsAt = (i: number) => (out[i].content as any[])[0].input.urls;
    // a2's four pages first (newest), then a1 gets what's left of the budget, skipping p5/p6.
    expect(out.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user']);
    expect(urlsAt(1)).toEqual(manyUrls.slice(0, 4));
    expect(urlsAt(5)).toEqual(manyUrls.slice(4, 8));
    expect(replayed.size).toBe(MAX_REPLAYED_PAGES);
  });

  it('leaves history without sources untouched', () => {
    const out = replayHistory(twoTurns.map(({ role, content }) => ({ role, content })), corpusByPath(corpus), new Map());
    expect(out).toEqual(twoTurns.map(({ role, content }) => ({ role, content })));
  });
});

describe('Claude index mode: the answer', () => {
  it('with no tool call, streams the text, cites the pages the answer links to, and reports summed usage', async () => {
    const client = fakeClient();
    const { events, logs } = await run(client);
    expect(events).toEqual([
      { type: 'text', text: 'Refunds close after week 3. See [Refund Policy](https://www.wssl.org/registration/refund-policy/).' },
      { type: 'citation', title: 'Refund Policy', url: corpus[0].url, quote: '' },
      { type: 'done', served_by: 'claude-haiku-5-5', usage: { prompt_tokens: 100 + 200 + 150, candidates_tokens: 50 } },
    ]);
    expect(logs).toEqual([{
      event: 'chat_index_mode', provider: 'anthropic', model: 'claude-haiku-5-5',
      search_model: 'claude-haiku-5-5', answer_model: 'claude-haiku-5-5',
      rounds: 0, pages_read: 0, replayed_pages: 0, prompt_tokens: 450, cached_tokens: 150, candidates_tokens: 50, turns: 2,
      search_stop: 'answered',
    }]);
  });

  it('reads the pages the model asks for, feeds them back as tool results, and cites them first', async () => {
    const client = fakeClient({ responses: [toolResponse([corpus[1].url]), textResponse()] });
    const { events } = await run(client);
    expect(client.createCalls).toHaveLength(2);
    const second = client.createCalls[1].params.messages;
    // The model's turn goes back verbatim — thinking block and signature included — then the result.
    expect(second[1]).toEqual({ role: 'assistant', content: client.createCalls[0] && toolResponse([corpus[1].url]).content });
    expect(second[2]).toEqual({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: JSON.stringify({ pages: [{ url: corpus[1].url, title: 'Contact', text: 'Email the registrar.' }] }) }],
    });
    expect(client.streamCalls[0].params.messages).toEqual([...second, nudge]);
    expect(events.filter((e) => e.type === 'citation')).toEqual([
      { type: 'citation', title: 'Contact', url: corpus[1].url, quote: '' },
      { type: 'citation', title: 'Refund Policy', url: corpus[0].url, quote: '' },
    ]);
  });

  it('answers unknown URLs with "(no such page)" and an unknown tool with an error result', async () => {
    const client = fakeClient({
      responses: [
        { ...toolResponse(['https://www.wssl.org/nope/']), content: [
          { type: 'tool_use', id: 'toolu_a', name: 'read_pages', input: { urls: ['https://www.wssl.org/nope/'] } },
          { type: 'tool_use', id: 'toolu_b', name: 'delete_site', input: {} },
        ] },
        textResponse(),
      ],
    });
    const { logs } = await run(client);
    const results = client.createCalls[1].params.messages[2].content;
    expect(results).toEqual([
      { type: 'tool_result', tool_use_id: 'toolu_a', content: JSON.stringify({ pages: [{ url: 'https://www.wssl.org/nope/', title: '', text: NO_SUCH_PAGE }] }) },
      { type: 'tool_result', tool_use_id: 'toolu_b', content: 'Unknown tool "delete_site"', is_error: true },
    ]);
    expect(logs[0]).toEqual({ event: 'anthropic_unknown_tool', model: DEFAULT_ANTHROPIC_MODEL, tool: 'delete_site' });
  });

  it('caps pages per call and per question, and stops after MAX_TOOL_ROUNDS', async () => {
    const client = fakeClient({ responses: [toolResponse(manyUrls), toolResponse(manyUrls, { id: 'toolu_2' }), toolResponse(manyUrls, { id: 'toolu_3' })] });
    const { events, logs } = await run(client, { corpus: manyCorpus, index: manyIndex });
    expect(client.createCalls).toHaveLength(MAX_TOOL_ROUNDS);
    const first = JSON.parse(client.createCalls[1].params.messages[2].content[0].content).pages;
    expect(first.map((p: any) => p.text)).toEqual(['Body 1', 'Body 2', 'Body 3', 'Body 4']);
    expect(first).toHaveLength(MAX_PAGES_PER_CALL);
    const second = JSON.parse(client.streamCalls[0].params.messages[4].content[0].content).pages;
    // Pages already read come back from memory; the budget then allows two more, and the rest is refused.
    expect(second.map((p: any) => p.text)).toEqual(['Body 1', 'Body 2', 'Body 3', 'Body 4']);
    expect(logs.at(-1)).toMatchObject({ rounds: 2, pages_read: 4, turns: 3 });
    expect(events.filter((e) => e.type === 'citation')).toHaveLength(4);
    expect(MAX_PAGES_PER_QUESTION).toBe(6);
  });

  it('spends the per-question budget across rounds and then says so', async () => {
    const client = fakeClient({ responses: [toolResponse(manyUrls.slice(0, 4)), toolResponse(manyUrls.slice(4, 8), { id: 'toolu_2' })] });
    await run(client, { corpus: manyCorpus, index: manyIndex });
    const second = JSON.parse(client.streamCalls[0].params.messages[4].content[0].content).pages;
    expect(second.map((p: any) => p.text)).toEqual(['Body 5', 'Body 6', PAGE_BUDGET_REACHED, PAGE_BUDGET_REACHED]);
  });

  it('does not run a tool call that max_tokens may have cut short, and answers from the map instead', async () => {
    const client = fakeClient({ responses: [toolResponse([corpus[0].url], { stop: 'max_tokens' })] });
    const { logs, events } = await run(client);
    expect(client.createCalls).toHaveLength(1);
    expect(client.streamCalls[0].params.messages).toEqual([{ role: 'user', content: 'How do refunds work?' }, nudge]);
    expect(logs[0]).toEqual({ event: 'anthropic_tool_turn_truncated', model: DEFAULT_ANTHROPIC_MODEL });
    expect(events[0].type).toBe('text');
  });
});

describe('Claude index mode: never a blank answer', () => {
  const split = { ANTHROPIC_ANSWER_MODEL: 'claude-sonnet-5-5', ANTHROPIC_ANSWER_EFFORT: 'medium' };

  it('when the search model reads nothing, the answer model gets one tool turn, and its pages are read and cited', async () => {
    const client = fakeClient({ responses: [textResponse(), toolResponse([corpus[1].url])], events: [textDelta('Email them.')] });
    const { events, logs } = await run(client, { env: split });
    expect(client.createCalls.map((c) => c.params.model)).toEqual([DEFAULT_ANTHROPIC_MODEL, 'claude-sonnet-5-5']);
    expect(client.createCalls[1].params).not.toHaveProperty('tool_choice');
    expect(client.createCalls[1].params.output_config).toEqual({ effort: 'low' });
    expect(client.streamCalls).toHaveLength(1);
    expect(client.streamCalls[0].params.messages.at(-2).content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'toolu_1' });
    expect(events.filter((e) => e.type === 'citation')).toEqual([{ type: 'citation', title: 'Contact', url: corpus[1].url, quote: '' }]);
    expect(logs.at(-1)).toMatchObject({ search_stop: 'answered', answer_model_searched: true, pages_read: 1, rounds: 1, turns: 3 });
  });

  it('the answer model may also answer from the map; nothing is appended and the answer streams', async () => {
    const client = fakeClient({ responses: [textResponse(), textResponse()] });
    await run(client, { env: split });
    expect(client.createCalls).toHaveLength(2);
    expect(client.streamCalls[0].params.messages).toEqual([{ role: 'user', content: 'How do refunds work?' }, nudge]);
  });

  it('gives the answer model no extra turn when pages were read, replayed, or there is only one model', async () => {
    const replayedHistory: ClientMessage[] = [
      { role: 'user', content: 'q1' },
      { role: 'assistant', content: 'a1', sources: [corpus[1].url] },
      { role: 'user', content: 'How do refunds work?' },
    ];
    const replay = fakeClient();
    await run(replay, { env: split, history: replayedHistory });
    expect(replay.createCalls).toHaveLength(1);
    const single = fakeClient();
    await run(single);
    expect(single.createCalls).toHaveLength(1);
  });

  it('an empty answer is written again by the search model, without the nudge or fallbacks', async () => {
    const client = fakeClient({ streams: [{ events: [] }, {}] });
    const { events, logs } = await run(client, { env: split });
    expect(client.streamCalls).toHaveLength(2);
    const retry = client.streamCalls[1].params;
    expect(retry.model).toBe(DEFAULT_ANTHROPIC_MODEL);
    expect(retry.output_config).toEqual({ effort: 'low' });
    expect(retry).not.toHaveProperty('fallbacks');
    expect(retry.messages).toEqual([{ role: 'user', content: 'How do refunds work?' }]);
    expect(events[0]).toEqual({ type: 'text', text: expect.stringContaining('Refunds close after week 3.') });
    expect(logs).toContainEqual({ event: 'anthropic_empty_answer', model: 'claude-sonnet-5-5', stop_reason: 'end_turn', search_stop: 'answered' });
    expect(logs.at(-1)).not.toHaveProperty('empty_answer');
  });

  it('if both passes are empty, says so instead of sending nothing', async () => {
    const client = fakeClient({ events: [] });
    const { events, logs } = await run(client, { env: split });
    expect(client.streamCalls).toHaveLength(2);
    expect(events[0]).toEqual({ type: 'text', text: EMPTY_ANSWER_TEXT });
    expect(events.at(-1)).toMatchObject({ type: 'done' });
    expect(logs.at(-1)).toMatchObject({ event: 'chat_index_mode', empty_answer: true });
  });

  it('with one model, an empty answer gets the fallback line after a single pass', async () => {
    const client = fakeClient({ events: [] });
    const { events } = await run(client);
    expect(client.streamCalls).toHaveLength(1);
    expect(events[0]).toEqual({ type: 'text', text: EMPTY_ANSWER_TEXT });
  });
});

describe('Claude index mode: refusals and cancellation', () => {
  it('turns a refusal on the tool turn into the friendly line without streaming', async () => {
    const client = fakeClient({ responses: [textResponse('', { stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'general_harms', explanation: '' } })] });
    const { events, logs } = await run(client);
    expect(client.streamCalls).toHaveLength(0);
    expect(events[0]).toEqual({ type: 'text', text: REFUSAL_TEXT });
    expect(events.at(-1)).toMatchObject({ type: 'done', served_by: 'claude-haiku-5-5' });
    expect(logs[0]).toMatchObject({ event: 'chat_index_mode', refused: true, turns: 1 });
  });

  it('appends the friendly line when the streamed answer ends in a refusal', async () => {
    const client = fakeClient({ events: [], final: textResponse('', { stop_reason: 'refusal' }) });
    const { events } = await run(client);
    expect(events[0]).toEqual({ type: 'text', text: REFUSAL_TEXT });
  });

  it('cancel aborts the in-flight requests', async () => {
    const client = fakeClient();
    const provider = createAnthropicIndexProvider({ ANTHROPIC_API_KEY: 'k' }, index, () => client);
    const stream = provider.stream(history, corpus, { kv: fakeKV() });
    const first = await stream.events[Symbol.asyncIterator]().next();
    expect(first.value.type).toBe('text');
    stream.cancel?.();
    expect(client.createCalls[0].options.signal.aborted).toBe(true);
  });

  it('surfaces an SDK error as a thrown error for the SSE layer, never as text', async () => {
    const err = Object.assign(new Error('credit balance too low'), { status: 400, name: 'BadRequestError' });
    const client = fakeClient({ responses: [err] });
    await expect(run(client)).rejects.toBe(err);
  });
});
