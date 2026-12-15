import crypto from 'node:crypto';
import { env } from './env.js';

/**
 * Self-hosted voice (sprint 1, VC-03 to VC-06): no xAI or OpenAI key.
 *
 * - Calls run through a LiveKit server. Bot HQ gives the browser a LiveKit room token; the token also asks LiveKit to
 *   send the voice worker (LIVEKIT_AGENT_NAME) into the room. The worker listens (Silero VAD + faster-whisper), speaks
 *   (Kokoro) and relays real work to the bot through Bot HQ, signed with a per-call token (voiceAgentToken).
 * - The voice preview and dictation use the same speech servers over their OpenAI-style HTTP APIs:
 *   LOCAL_TTS_URL (Kokoro-FastAPI: POST /audio/speech) and LOCAL_STT_URL (faster-whisper, e.g. Speaches:
 *   POST /audio/transcriptions).
 *
 * Each part works on its own: with only LOCAL_STT_URL set, dictation is local and calls still use another provider.
 */

const val = (name: string) => (process.env[name] ?? '').trim();
const base = (name: string) => val(name).replace(/\/+$/, '');

export const localTts = () => ({ url: base('LOCAL_TTS_URL'), model: val('LOCAL_TTS_MODEL') || 'kokoro', key: val('LOCAL_TTS_KEY') });
// small: 2.7 s for a 5 s clip on a 4-core CPU; large-v3-turbo took 15 s there (VC-07, agents/voice-worker/bench.py).
export const localStt = () => ({ url: base('LOCAL_STT_URL'), model: val('LOCAL_STT_MODEL') || 'small', key: val('LOCAL_STT_KEY') });
export const livekit = () => ({ url: base('LIVEKIT_URL'), apiKey: val('LIVEKIT_API_KEY'), apiSecret: val('LIVEKIT_API_SECRET'), agentName: val('LIVEKIT_AGENT_NAME') || 'bothq-voice' });

export type LocalPart = 'call' | 'tts' | 'stt';
/** Whether that part of local voice is set up on this server. */
export function localReady(part: LocalPart): boolean {
  if (part === 'tts') return !!localTts().url;
  if (part === 'stt') return !!localStt().url;
  const lk = livekit();
  return !!(lk.url && lk.apiKey && lk.apiSecret);
}
export const anyLocal = () => localReady('call') || localReady('tts') || localReady('stt');

// ---------- voices (VC-06) ----------

/** Kokoro's English voices, by gender. */
export const KOKORO_VOICES = {
  female: ['af_heart', 'af_bella', 'af_nicole', 'af_sarah', 'af_sky', 'af_nova', 'af_aoede', 'af_kore', 'af_jessica', 'af_river', 'af_alloy', 'bf_emma', 'bf_isabella', 'bf_alice', 'bf_lily'],
  male: ['am_michael', 'am_adam', 'am_echo', 'am_eric', 'am_fenrir', 'am_liam', 'am_onyx', 'am_puck', 'bm_george', 'bm_lewis', 'bm_daniel', 'bm_fable'],
};
const ALL_KOKORO = new Set([...KOKORO_VOICES.female, ...KOKORO_VOICES.male]);

/** Saved xAI (and OpenAI) voice names → the closest Kokoro voice of the same gender, so every bot keeps its voice. */
export const KOKORO_BY_NAME: Record<string, string> = {
  // xAI, female
  luna: 'af_heart', ara: 'af_bella', eve: 'af_nicole', celeste: 'af_sarah', aurora: 'af_sky', liora: 'af_nova', iris: 'af_aoede', ursa: 'bf_emma', carina: 'bf_isabella',
  // xAI, male
  leo: 'am_michael', rex: 'am_onyx', sal: 'am_adam', orion: 'am_eric', atlas: 'bm_george', helios: 'am_liam', lumen: 'am_echo', lux: 'am_puck', cosmo: 'am_fenrir',
  zenith: 'bm_lewis', perseus: 'bm_daniel', castor: 'am_adam', rigel: 'am_michael', kepler: 'am_eric', sirius: 'am_onyx', naksh: 'am_liam', zagan: 'bm_fable',
  altair: 'am_echo', helix: 'am_puck',
  // OpenAI (the old fallback)
  marin: 'af_heart', coral: 'af_bella', shimmer: 'af_nicole', sage: 'af_sarah', nova: 'af_nova', alloy: 'af_alloy', fable: 'bf_alice',
  cedar: 'am_michael', ash: 'am_adam', echo: 'am_echo', onyx: 'am_onyx', verse: 'am_eric', ballad: 'bm_fable',
};

/** Kokoro voices for the languages it speaks besides English: [female, male]. */
const KOKORO_BY_LANGUAGE: Record<string, [string, string]> = {
  es: ['ef_dora', 'em_alex'], fr: ['ff_siwis', 'ff_siwis'], hi: ['hf_alpha', 'hm_omega'], it: ['if_sara', 'im_nicola'],
  ja: ['jf_alpha', 'jm_kumo'], pt: ['pf_dora', 'pm_alex'], zh: ['zf_xiaobei', 'zm_yunjian'],
};

/**
 * The Kokoro voice for a saved voice and call language. A Kokoro id passes through. For a language Kokoro speaks, a
 * voice of that language with the same gender; otherwise (and for English or auto) the English voice.
 */
export function kokoroVoice(saved: string, language = 'auto'): string {
  const name = String(saved ?? '').trim().toLowerCase();
  const english = ALL_KOKORO.has(name) ? name : KOKORO_BY_NAME[name] ?? 'af_heart';
  const lang = KOKORO_BY_LANGUAGE[String(language).toLowerCase().split('-')[0]];
  if (!lang) return english;
  return lang[english[1] === 'm' ? 1 : 0];
}

// ---------- LiveKit room token (VC-04) ----------

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

/** An HS256 JWT signed with the LiveKit API secret (LiveKit's access-token format, without its SDK). */
function signJwt(payload: Record<string, unknown>, secret: string): string {
  const head = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

export interface LiveKitGrant { room: string; identity: string; name: string; ttlSeconds: number; agentMetadata: Record<string, unknown> }

/**
 * A token for the person on the call: join this one room, publish the mic, receive the bot. It also dispatches the voice
 * worker into the room with the metadata it needs to find the call (callId and its signed token, never a key).
 */
export function livekitToken(g: LiveKitGrant): { token: string; expiresAt: number } {
  const lk = livekit();
  const nowS = Math.floor(Date.now() / 1000);
  const exp = nowS + g.ttlSeconds;
  const token = signJwt({
    iss: lk.apiKey, sub: g.identity, name: g.name, nbf: nowS - 5, exp, jti: crypto.randomUUID(),
    video: { room: g.room, roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: true },
    roomConfig: { agents: [{ agentName: lk.agentName, metadata: JSON.stringify(g.agentMetadata) }] },
  }, lk.apiSecret);
  return { token, expiresAt: exp };
}

// ---------- the worker's per-call token (VC-03) ----------

/** What the voice worker shows Bot HQ for one call. Valid only while that call is open. */
export const voiceAgentToken = (callId: string) => crypto.createHmac('sha256', env.sessionSecret).update(`voice-agent:${callId}`).digest('hex');

export function voiceAgentTokenOk(callId: string, given: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(voiceAgentToken(callId));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Headers for a local speech server (an optional key, for a server behind a proxy). */
export const localHeaders = (key: string): Record<string, string> => (key ? { Authorization: `Bearer ${key}` } : {});
