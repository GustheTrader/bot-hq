import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BridgeLink, socketUrl } from '../src/voice/bridge';

test('the bridge address is on this page’s server, or the one the server names', () => {
  assert.equal(socketUrl('/voice-audio', 'https://hq.example.com/x'), 'wss://hq.example.com/voice-audio');
  assert.equal(socketUrl('/voice-audio', 'http://localhost:5173/'), 'ws://localhost:5173/voice-audio');
  assert.equal(socketUrl('wss://ws.example.com/voice-audio', 'https://hq.example.com/'), 'wss://ws.example.com/voice-audio');
});

test('a call over the bridge: join, sound both ways, captions, and how it ends', () => {
  class Sock {
    static OPEN = 1; static last: Sock;
    readyState = 1; bufferedAmount = 0; binaryType = ''; sent: unknown[] = [];
    onopen?: () => void; onclose?: () => void; onmessage?: (m: { data: unknown }) => void;
    constructor() { Sock.last = this; }
    send(x: unknown) { this.sent.push(x); }
    close() { this.onclose?.(); }
  }
  const g = globalThis as Record<string, unknown>;
  const before = [g.WebSocket, g.location];
  g.WebSocket = Sock; g.location = { href: 'https://hq.example.com/' };
  try {
    const log: unknown[] = [];
    const make = () => new BridgeLink({
      onAgentJoined: () => log.push('agent'), onClosed: (r) => log.push(['closed', r]), onState: (s) => log.push(s),
      onCaption: (...a) => log.push(a), onTask: (...a) => log.push(a), onAudio: (p) => log.push([...p]),
    });
    const link = make();
    link.connect('/voice-audio', 'pass');
    const s = Sock.last;
    s.onopen!();
    const mic = new Int16Array([1, 2]);
    link.sendAudio(mic);
    s.bufferedAmount = 300_000;
    link.sendAudio(new Int16Array([3])); // a stalled network: dropped
    link.sendNote('done');
    assert.deepEqual(s.sent, ['{"type":"join","token":"pass"}', mic, '{"type":"note","text":"done"}']);

    const say = (o: object) => s.onmessage!({ data: JSON.stringify(o) });
    say({ type: 'agent' });
    say({ type: 'state', state: 'speaking' });
    s.onmessage!({ data: new Int16Array([5, 6]).buffer });
    say({ type: 'caption', id: 'c1', role: 'user', text: 'hello', final: true, mode: 'set' });
    say({ type: 'task', seq: 4, request: 'look it up' });
    say({ type: 'closed', reason: '' }); // it said goodbye
    s.onmessage!({ data: new Int16Array([7]).buffer }); // late
    assert.deepEqual(log, ['agent', { listening: false, thinking: false, speaking: true }, [5, 6], ['c1', 'user', 'hello', true, 'set'], [4, 'look it up'], ['closed', '']]);

    log.length = 0;
    make().connect('/voice-audio', 'pass');
    Sock.last.onclose!();
    assert.deepEqual(log, [['closed', 'Call dropped']]);
  } finally { [g.WebSocket, g.location] = before; }
});

test('over WebRTC, a bot is heard once its track carried sound, not when silence plays', async () => {
  const { loud } = await import('../src/voice/livekit');
  const track = (totalAudioEnergy?: number) => new Map<string, any>([['c', { type: 'codec' }], ['a', { type: 'inbound-rtp', totalAudioEnergy }]]);
  assert.deepEqual([undefined, track(), track(0), track(1e-8), track(0.002)].map(loud), [false, false, false, false, true]);
});
