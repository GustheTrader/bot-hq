import type { ServerEvent, VoiceEngineOption, VoiceOption } from '@shared/types';

export interface VoiceSession {
  callId: string;
  /** Which backend minted this call: xAI Grok voice, the OpenAI realtime fallback, or self-hosted (LiveKit). */
  provider?: 'xai' | 'openai' | 'local';
  /** The LiveKit room of a self-hosted call; websocketUrl is the LiveKit server and clientSecret the room token. */
  room?: string;
  /** A self-hosted call whose sound goes over a WebSocket (voice/bridge.ts) instead of WebRTC. */
  audioUrl?: string;
  /** Another voice can take this call over if it is not heard. */
  backup?: boolean;
  clientSecret: string;
  expiresAt: number;
  model: string;
  websocketUrl: string;
  /** Exact `Sec-WebSocket-Protocol` list the socket needs; differs per provider. */
  authSubprotocols?: string[];
  sampleRate: number;
  instructions: string;
  /** The record the call is about, to send as a message once connected. */
  subject?: string;
  voice: string;
  speed: number;
  language: string;
  tools: unknown[];
  session: Record<string, unknown>;
}

/** The record a call was started about; the server keeps only these fields (server/src/voice.ts, callSubject). */
export interface CallSubject { kind: 'contact' | 'company'; name?: string | null; email?: string | null; company?: string | null; domain?: string | null; id?: string | null }

export interface VoiceOptions { voices: VoiceOption[]; languages: { code: string; name: string }[]; speeds: number[]; engines?: VoiceEngineOption[] }

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`/api/voice${path}`, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = ((await res.json()) as { error?: string }).error ?? msg; } catch { /* not json */ }
    throw new Error(msg || `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

let optionsPromise: Promise<VoiceOptions> | null = null;

type VoiceLandedOutcome = Extract<ServerEvent, { type: 'voice-landed' }>['outcome'];

export const voiceApi = {
  options: () => (optionsPromise ??= fetch('/api/voice/options', { credentials: 'include' }).then((r) => {
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json() as Promise<VoiceOptions>;
  }).catch((e) => { optionsPromise = null; throw e; })),
  /** `insteadOf`: a self-hosted call that was not heard, to go on with the next provider. */
  session: (botId: string, about?: CallSubject, insteadOf?: string) => post<VoiceSession>('/session', { botId, about, aboutAsMessage: true, insteadOf }),
  tool: (botId: string, callId: string, name: string, args: unknown) => post<{ output: string; taskSeq?: number }>('/tool', { botId, callId, name, args }),
  /** Results of the call's hand-offs so far, for any the event stream missed while it was reconnecting. */
  landed: async (botId: string, callId: string) => {
    const res = await fetch(`/api/voice/landed?botId=${encodeURIComponent(botId)}&callId=${encodeURIComponent(callId)}`, { credentials: 'include' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json() as { landed: { taskSeq: number; outcome: VoiceLandedOutcome; note: string }[] }).landed;
  },
  end: (botId: string, callId: string, transcript: { role: 'user' | 'assistant'; text: string }[], error?: string) => post<{ ok: true }>('/end', { botId, callId, transcript, error }),
  /** Best-effort end on tab close. */
  endBeacon: (botId: string, callId: string, transcript: { role: 'user' | 'assistant'; text: string }[]) => {
    try { navigator.sendBeacon('/api/voice/end', new Blob([JSON.stringify({ botId, callId, transcript })], { type: 'application/json' })); } catch { /* ignore */ }
  },
  async preview(p: { botId: string; voice?: string; speed?: number; language?: string; text?: string }): Promise<Int16Array> {
    const res = await fetch('/api/voice/preview', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...p, codec: 'pcm' }) });
    if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? 'Preview unavailable');
    const buf = await res.arrayBuffer();
    return new Int16Array(buf, 0, buf.byteLength >> 1);
  },
  async transcribe(blob: Blob, language?: string): Promise<string> {
    const fd = new FormData();
    if (language) fd.append('language', language);
    const ext = blob.type.includes('ogg') ? 'ogg' : blob.type.includes('mp4') ? 'm4a' : 'webm';
    fd.append('file', blob, `dictation.${ext}`);
    const res = await fetch('/api/voice/stt', { method: 'POST', credentials: 'include', body: fd });
    if (!res.ok) {
      let msg = 'Transcription failed';
      try { msg = ((await res.json()) as { error?: string }).error ?? msg; } catch { /* not json */ }
      throw new Error(msg);
    }
    return ((await res.json()) as { text: string }).text;
  },
};
