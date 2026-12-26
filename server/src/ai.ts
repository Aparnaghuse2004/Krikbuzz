import { DeliveryFact, fallbackCommentary, validateCommentary } from './domain.js';

type Provider = 'groq' | 'openrouter' | 'gemini';
function configuration() {
  const provider = (process.env.AI_PROVIDER || '').toLowerCase() as Provider;
  const key = provider === 'groq' ? process.env.GROQ_API_KEY : provider === 'openrouter' ? process.env.OPENROUTER_API_KEY : provider === 'gemini' ? process.env.GEMINI_API_KEY : undefined;
  if (!key || !['groq', 'openrouter', 'gemini'].includes(provider)) return null;
  const model = process.env.AI_MODEL || (provider === 'groq' ? 'llama-3.3-70b-versatile' : provider === 'openrouter' ? 'openai/gpt-4o-mini' : 'gemini-2.0-flash');
  return { provider, key, model };
}
export function aiConfigured(): boolean { return configuration() !== null; }

async function requestText(system: string, prompt: string, timeoutMs: number): Promise<string> {
  const config = configuration();
  if (!config) throw new Error('AI provider is not configured');
  let response: Response;
  if (config.provider === 'gemini') {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.model)}:generateContent?key=${encodeURIComponent(config.key)}`;
    response = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(timeoutMs), headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0.1, maxOutputTokens: 100 } }) });
  } else {
    const url = config.provider === 'groq' ? 'https://api.groq.com/openai/v1/chat/completions' : 'https://openrouter.ai/api/v1/chat/completions';
    response = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(timeoutMs), headers: { Authorization: `Bearer ${config.key}`, 'Content-Type': 'application/json', ...(config.provider === 'openrouter' ? { 'HTTP-Referer': process.env.CLIENT_ORIGIN || 'http://localhost:5173', 'X-Title': 'Krikbuzz Live' } : {}) }, body: JSON.stringify({ model: config.model, temperature: 0.1, max_tokens: 100, messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }] }) });
  }
  if (!response.ok) {
    const error = new Error(`AI provider returned HTTP ${response.status}`) as Error & { status?: number; retryAfter?: number };
    error.status = response.status;
    error.retryAfter = Number(response.headers.get('retry-after')) || undefined;
    throw error;
  }
  const data: any = await response.json();
  const text = config.provider === 'gemini' ? data.candidates?.[0]?.content?.parts?.map((p: any) => p.text || '').join('').trim() : data.choices?.[0]?.message?.content?.trim();
  if (typeof text !== 'string' || !text) throw new Error('AI provider returned empty content');
  return text;
}

export async function generateAiCommentary(ball: DeliveryFact): Promise<string | null> {
  try {
    const text = await requestText('Write one short cricket commentary sentence using only supplied delivery facts. Do not infer shot type, field placement, player intent, match situation, or statistics. Return only the sentence.', JSON.stringify(ball), Number(process.env.AI_TIMEOUT_MS || 5000));
    return validateCommentary(text, ball) ? text : null;
  } catch (error) {
    const status = (error as { status?: number }).status;
    // A small retry for transient provider failures; no retry for permanent errors.
    if ((status === 429 || (status && status >= 500)) && process.env.AI_RETRY !== 'false') {
      const retryAfter = (error as { retryAfter?: number }).retryAfter;
      await new Promise(resolve => setTimeout(resolve, Math.min((retryAfter || 1) * 1000, 3000)));
      try {
        const text = await requestText('Write one short cricket commentary sentence using only supplied delivery facts. Do not infer events or statistics. Return only the sentence.', JSON.stringify(ball), Number(process.env.AI_TIMEOUT_MS || 5000));
        return validateCommentary(text, ball) ? text : null;
      } catch { return null; }
    }
    return null;
  }
}

export async function answerWithAi(question: string, facts: Record<string, unknown>): Promise<string | null> {
  try {
    const text = await requestText('Answer the question using only the supplied JSON match facts. If they do not contain the answer, respond exactly: I don\'t have enough match data to answer that yet. Do not add unsupported numbers, players, events, or assumptions. Return a concise plain text answer.', JSON.stringify({ question, facts }), Number(process.env.AI_TIMEOUT_MS || 5000));
    const answer = text.replace(/^\s+|\s+$/g, '').slice(0, 500);
    // Every number used in the response must appear in the structured context.
    const supplied = new Set(JSON.stringify(facts).match(/\b\d+(?:\.\d+)?\b/g) || []);
    const claims = answer.match(/\b\d+(?:\.\d+)?\b/g) || [];
    return claims.every(number => supplied.has(number)) ? answer : null;
  } catch { return null; }
}

export function fallbackFor(ball: DeliveryFact): string { return fallbackCommentary(ball); }
