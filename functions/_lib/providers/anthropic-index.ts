import Anthropic from '@anthropic-ai/sdk';
import type { BetaMessageStreamParams } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import type { CorpusDoc } from '../corpus-types';
import type { ClientMessage } from '../chat';
import { SYSTEM_PROMPT } from '../chat';
import { corpusByPath, extractCitations, findDoc } from '../gemini-corpus';
import type { IndexEntry } from '../index-types';
import { renderIndex } from '../index-types';
import {
  INDEX_PREAMBLE,
  MAX_PAGES_PER_CALL,
  MAX_PAGES_PER_QUESTION,
  MAX_TOOL_ROUNDS,
  READ_PAGES_DESCRIPTION,
  READ_PAGES_TOOL_NAME,
  resolveReadPages,
  todayLine,
  urlsFromInput,
} from '../read-pages';
import type { ReadPage } from '../read-pages';
import { REFUSAL_TEXT } from '../sse';
import type { ProviderEvent } from '../sse';
import type { LogLine, Provider, ProviderDeps, ProviderStream } from './types';

/**
 * Claude in retrieval mode "index" — the same page map + `read_pages` loop as the Gemini
 * provider (see `../read-pages.ts`). Two models can split the work: the search model (Claude
 * Haiku 5.5 by default) runs the tool turns that pick pages, and the answer model (the search
 * model unless ANTHROPIC_ANSWER_MODEL is set; wrangler.toml sets Claude Sonnet 5.5) writes the
 * streamed answer from the pages read.
 *
 * Request shape, and why:
 *  - The system prompt carries the page map and is identical on every question, so it gets a
 *    prompt-cache breakpoint: the map is read back at a tenth of the input price. (Caches are
 *    per model, so with two models each keeps its own copy.) Today's date follows it, uncached.
 *  - Thinking is left at the model's default (adaptive). The tool turns run at `low` effort
 *    (picking pages from a map is a lookup); the answer runs at ANTHROPIC_ANSWER_EFFORT, which
 *    defaults to the same `low`.
 *  - The tool turns are ordinary non-streaming calls with a small output budget (the model
 *    only has to ask for pages); the answer is always streamed, always with the tool declared
 *    but switched off (`tool_choice: none`), so the visitor sees text as soon as it exists.
 *  - The model's turns go back verbatim (`response.content`), thinking blocks included, which
 *    is what keeps a multi-turn request valid on current Claude models. (A thinking block the
 *    answer model can't read is dropped by the API, unbilled.)
 *  - Earlier answers carry the URLs they were built from (`ClientMessage.sources`); those pages
 *    are replayed as the `read_pages` round that produced them, so the model sees what its old
 *    answers rest on instead of retracting them as unsupported.
 *  - Haiku has no server-side refusal fallback; Sonnet 5.5, Opus 5.x and Fable 5.x do, and
 *    get `fallbacks: "default"` on the answer turn. A `refusal` that still comes back becomes
 *    the same friendly line the other providers use.
 */
export const DEFAULT_ANTHROPIC_MODEL = 'claude-haiku-5-5';
export const ANTHROPIC_EFFORT = 'low' as const;
export type Effort = 'low' | 'medium' | 'high';
const EFFORTS: readonly string[] = ['low', 'medium', 'high'];
/** Tool turns only have to produce a tool call (plus whatever the model thinks first). */
export const TOOL_TURN_MAX_TOKENS = 2048;
/** Adaptive thinking shares this with the answer, so it leaves room for a medium-effort think. */
export const ANSWER_MAX_TOKENS = 8192;
export const CACHE_TTL = '1h' as const;
export const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
/** Models with server-side refusal fallbacks (Haiku has none). */
export const supportsFallbacks = (model: string) => /^claude-(sonnet-5-5|opus-5|fable-5)/.test(model);
/** Pages replayed from earlier answers, newest answers first, so old turns can't crowd out new. */
export const MAX_REPLAYED_PAGES = 8;
export const REPLAY_TOOL_ID_PREFIX = 'toolu_replay_';
/** Why the page search ended: the model chose to answer, a cut-off tool call, a refusal, or the round limit. */
export type SearchStop = 'answered' | 'truncated' | 'refused' | 'rounds';
/** Appended as a mid-conversation system message on the answer turn (tools are off there). */
export const ANSWER_NOW =
  'Page reading is finished. Write your answer now from the pages above and the page map. If they do not cover the question, say so and point the visitor to the Contact page (/about/contact/).';
/** Shown only if both answer passes came back with no text. */
export const EMPTY_ANSWER_TEXT =
  "Sorry, I couldn't put an answer together just now. Please try asking again, or see the [Contact page](/about/contact/) to reach the league.";

export const READ_PAGES_TOOL: Anthropic.Beta.BetaTool = {
  name: READ_PAGES_TOOL_NAME,
  description: READ_PAGES_DESCRIPTION,
  input_schema: {
    type: 'object',
    properties: {
      urls: {
        type: 'array',
        items: { type: 'string' },
        description: `The page URLs to read, at most ${MAX_PAGES_PER_CALL}.`,
      },
    },
    required: ['urls'],
    additionalProperties: false,
  },
};

export interface AnthropicIndexEnv {
  ANTHROPIC_API_KEY: string;
  /** The search model (tool turns), and the answer model unless that is set; see wrangler.toml. */
  ANTHROPIC_MODEL?: string;
  /** The model that writes the answer; defaults to ANTHROPIC_MODEL. */
  ANTHROPIC_ANSWER_MODEL?: string;
  /** `low` | `medium` | `high` for the answer turn; defaults to `low`. */
  ANTHROPIC_ANSWER_EFFORT?: string;
}

/** The slice of the SDK client this provider uses, so tests can hand in a fake. */
export interface AnthropicIndexClient {
  beta: {
    messages: {
      create(params: Anthropic.Beta.MessageCreateParamsNonStreaming, options?: { signal?: AbortSignal }): Promise<Anthropic.Beta.BetaMessage>;
      stream(
        params: BetaMessageStreamParams,
        options?: { signal?: AbortSignal },
      ): AsyncIterable<Anthropic.Beta.BetaRawMessageStreamEvent> & { finalMessage(): Promise<Anthropic.Beta.BetaMessage>; abort?(): void };
    };
  };
}
export type AnthropicClientFactory = (apiKey: string) => AnthropicIndexClient;
export const defaultAnthropicClientFactory: AnthropicClientFactory = (apiKey) => new Anthropic({ apiKey });

/**
 * The visitor's history as Claude messages. An earlier answer that lists its `sources` is
 * preceded by the `read_pages` round that fetched them — a synthetic tool call and its result —
 * so the pages are in front of the model again. Each page appears once (at the latest answer
 * that used it), and
 * at most MAX_REPLAYED_PAGES are replayed, the newest answers' pages first. Replayed pages go
 * into `replayed`, so asking for one again costs nothing from this question's page budget.
 */
export function replayHistory(
  history: ClientMessage[],
  byPath: Map<string, CorpusDoc>,
  replayed: Map<string, ReadPage>,
): Anthropic.Beta.BetaMessageParam[] {
  // Choose the pages newest-first, then lay the messages out in order.
  const chosen = new Map<number, ReadPage[]>();
  const taken = new Set<string>();
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m.role !== 'assistant' || !m.sources?.length) continue;
    const pages: ReadPage[] = [];
    for (const url of m.sources) {
      if (taken.size >= MAX_REPLAYED_PAGES) break;
      const doc = findDoc(url, byPath);
      if (!doc || taken.has(doc.url)) continue;
      taken.add(doc.url);
      pages.push({ url: doc.url, title: doc.title, text: doc.text });
    }
    if (pages.length) chosen.set(i, pages);
  }
  const out: Anthropic.Beta.BetaMessageParam[] = [];
  history.forEach((m, i) => {
    const pages = chosen.get(i);
    if (pages) {
      const id = `${REPLAY_TOOL_ID_PREFIX}${i}`;
      for (const p of pages) replayed.set(p.url, p);
      out.push({ role: 'assistant', content: [{ type: 'tool_use', id, name: READ_PAGES_TOOL_NAME, input: { urls: pages.map((p) => p.url) } }] });
      out.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: JSON.stringify({ pages }) }] });
    }
    out.push({ role: m.role, content: m.content });
  });
  return out;
}

export interface AnthropicModels {
  /** Runs the tool turns that pick pages. */
  search: string;
  /** Writes the streamed answer. */
  answer: string;
  answerEffort: Effort;
}

export async function* anthropicIndexEvents(
  makeClient: AnthropicClientFactory,
  apiKey: string,
  models: AnthropicModels,
  history: ClientMessage[],
  corpus: CorpusDoc[],
  index: IndexEntry[],
  deps: ProviderDeps,
  signal: AbortSignal,
): AsyncGenerator<ProviderEvent> {
  // Constructed inside the generator so a constructor throw becomes an SSE `error` event.
  const client = makeClient(apiKey);
  const log: LogLine | undefined = deps.log;
  const model = models.search;
  if (index.length === 0) log?.({ event: 'anthropic_index_missing', model });
  const byPath = corpusByPath(corpus);

  const system: Anthropic.Beta.BetaTextBlockParam[] = [
    {
      type: 'text',
      text: `${SYSTEM_PROMPT}\n\n${INDEX_PREAMBLE}\n\n${renderIndex(index)}`,
      cache_control: { type: 'ephemeral', ttl: CACHE_TTL },
    },
    // After the breakpoint, so a new day does not throw away the cached map.
    { type: 'text', text: todayLine(deps.now) },
  ];
  const shared = { system, tools: [READ_PAGES_TOOL] };
  const replayed = new Map<string, ReadPage>();
  const messages = replayHistory(history, byPath, replayed);

  const read: ReadPage[] = [];
  // Seeded with the replayed pages: asking for one again is free, and it is cited if asked for.
  const alreadyRead = new Map<string, ReadPage>(replayed);
  let rounds = 0;
  let turns = 0;
  let promptTokens = 0;
  let cachedTokens = 0;
  let outputTokens = 0;
  let served = models.answer;
  let refused = false;

  function addUsage(usage: Anthropic.Beta.BetaUsage | undefined) {
    if (!usage) return;
    promptTokens += (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
    cachedTokens += usage.cache_read_input_tokens ?? 0;
    outputTokens += usage.output_tokens ?? 0;
  }

  /**
   * One tool turn on `turnModel`. Returns why the search should stop, or `tools` when the model
   * asked for pages (they are read and appended, and another turn may follow).
   */
  async function toolTurn(turnModel: string): Promise<SearchStop | 'tools'> {
    const response = await client.beta.messages.create(
      { ...shared, model: turnModel, output_config: { effort: ANTHROPIC_EFFORT }, max_tokens: TOOL_TURN_MAX_TOKENS, messages: [...messages] },
      { signal },
    );
    turns += 1;
    addUsage(response.usage);
    if (response.stop_reason === 'refusal') {
      if (response.model) served = response.model;
      return 'refused';
    }
    const toolUses = response.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use');
    if (toolUses.length === 0) return 'answered'; // the model wants to answer; the streaming turn does it
    if (response.stop_reason === 'max_tokens') {
      // The tool input may have been cut short. Not run, and not appended either — a tool_use
      // without its result would make the next request malformed. Answer from the map alone.
      log?.({ event: 'anthropic_tool_turn_truncated', model: turnModel });
      return 'truncated';
    }
    rounds += 1;
    messages.push({ role: 'assistant', content: response.content });

    const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
    for (const use of toolUses) {
      if (use.name !== READ_PAGES_TOOL_NAME) {
        // Not a tool this provider offers. Every call still needs a result or the next turn
        // is malformed, so it gets an error one.
        log?.({ event: 'anthropic_unknown_tool', model, tool: use.name });
        results.push({ type: 'tool_result', tool_use_id: use.id, content: `Unknown tool "${use.name}"`, is_error: true });
        continue;
      }
      const urls = urlsFromInput((use.input as { urls?: unknown } | null)?.urls);
      const { pages, resolved } = resolveReadPages(urls, byPath, MAX_PAGES_PER_QUESTION - read.length, alreadyRead);
      read.push(...resolved);
      // A replayed page asked for again is a source of this answer too.
      for (const p of pages) if (replayed.has(p.url) && !read.some((r) => r.url === p.url)) read.push(p);
      results.push({ type: 'tool_result', tool_use_id: use.id, content: JSON.stringify({ pages }) });
    }
    messages.push({ role: 'user', content: results });
    return 'tools';
  }

  let stop: SearchStop = 'rounds';
  while (rounds < MAX_TOOL_ROUNDS) {
    const outcome = await toolTurn(model);
    if (outcome === 'tools') continue;
    stop = outcome;
    break;
  }
  // The search model chose to answer from the map alone. A stronger answer model asked to write
  // from nothing but the map tends to want a page it can no longer fetch (tools are off on the
  // answer turn) and returns no text at all, so it gets one tool turn of its own first.
  let answerModelSearched = false;
  if (stop === 'answered' && read.length === 0 && replayed.size === 0 && models.answer !== model) {
    answerModelSearched = true;
    const outcome = await toolTurn(models.answer);
    if (outcome === 'refused') stop = 'refused';
  }
  refused = stop === 'refused';

  let answer = '';
  let emptyAnswer = false;
  if (!refused) {
    // Pass 1: the answer model, told that reading is over. Pass 2, only if pass 1 wrote nothing:
    // the search model, which has always answered from the map when it had to.
    const passes: { model: string; effort: Effort; nudge: boolean }[] = [
      { model: models.answer, effort: models.answerEffort, nudge: true },
      ...(models.answer !== model ? [{ model, effort: ANTHROPIC_EFFORT, nudge: false }] : []),
    ];
    for (const pass of passes) {
      const fallback = supportsFallbacks(pass.model) ? { betas: [FALLBACK_BETA], fallbacks: 'default' as const } : {};
      const passMessages: Anthropic.Beta.BetaMessageParam[] = pass.nudge
        ? [...messages, { role: 'system', content: ANSWER_NOW }]
        : [...messages];
      const stream = client.beta.messages.stream(
        {
          ...shared,
          ...fallback,
          model: pass.model,
          output_config: { effort: pass.effort },
          max_tokens: ANSWER_MAX_TOKENS,
          tool_choice: { type: 'none' },
          messages: passMessages,
        },
        { signal },
      );
      for await (const event of stream) {
        if (event.type === 'content_block_delta' && event.delta.type === 'text_delta' && event.delta.text) {
          answer += event.delta.text;
          yield { type: 'text', text: event.delta.text };
        }
      }
      const final = await stream.finalMessage();
      turns += 1;
      addUsage(final.usage);
      if (final.model) served = final.model;
      if (final.stop_reason === 'refusal') {
        refused = true;
        break;
      }
      if (answer.trim()) break;
      log?.({ event: 'anthropic_empty_answer', model: pass.model, stop_reason: final.stop_reason, search_stop: stop });
    }
    if (!refused && !answer.trim()) {
      emptyAnswer = true;
      answer = EMPTY_ANSWER_TEXT;
      yield { type: 'text', text: EMPTY_ANSWER_TEXT };
    }
  }
  if (refused) yield { type: 'text', text: REFUSAL_TEXT };

  // Metadata only: never the map, the pages, the question or the answer.
  log?.({
    event: 'chat_index_mode',
    provider: 'anthropic',
    model: served,
    search_model: models.search,
    answer_model: models.answer,
    rounds,
    pages_read: read.length,
    replayed_pages: replayed.size,
    prompt_tokens: promptTokens,
    cached_tokens: cachedTokens,
    candidates_tokens: outputTokens,
    turns,
    search_stop: stop,
    ...(answerModelSearched ? { answer_model_searched: true } : {}),
    ...(emptyAnswer ? { empty_answer: true } : {}),
    ...(refused ? { refused: true } : {}),
  });

  // Sources are the pages the model actually read, in the order it read them, plus any other
  // corpus page the answer links to; a page in both appears once.
  const seen = new Set<string>();
  for (const page of read) {
    if (seen.has(page.url)) continue;
    seen.add(page.url);
    yield { type: 'citation', title: page.title, url: page.url, quote: '' };
  }
  for (const c of extractCitations(answer, corpus)) {
    if (seen.has(c.url)) continue;
    seen.add(c.url);
    yield { type: 'citation', title: c.title, url: c.url, quote: '' };
  }
  yield { type: 'done', served_by: served, usage: { prompt_tokens: promptTokens, candidates_tokens: outputTokens } };
}

export function resolveModels(env: AnthropicIndexEnv): AnthropicModels {
  const search = env.ANTHROPIC_MODEL?.trim() || DEFAULT_ANTHROPIC_MODEL;
  const answer = env.ANTHROPIC_ANSWER_MODEL?.trim() || search;
  const effort = env.ANTHROPIC_ANSWER_EFFORT?.trim().toLowerCase() ?? '';
  return { search, answer, answerEffort: EFFORTS.includes(effort) ? (effort as Effort) : ANTHROPIC_EFFORT };
}

export function createAnthropicIndexProvider(
  env: AnthropicIndexEnv,
  index: IndexEntry[],
  makeClient: AnthropicClientFactory = defaultAnthropicClientFactory,
): Provider {
  const models = resolveModels(env);
  return {
    name: 'anthropic',
    retrieval: 'index',
    stream(history: ClientMessage[], corpus: CorpusDoc[], deps: ProviderDeps): ProviderStream {
      const controller = new AbortController();
      return {
        events: anthropicIndexEvents(makeClient, env.ANTHROPIC_API_KEY, models, history, corpus, index, deps, controller.signal),
        cancel: () => controller.abort(),
      };
    },
  };
}
