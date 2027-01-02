import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_OLLAMA_MODEL,
  OLLAMA_MODELS,
  OLLAMA_PROVIDER,
  bareOllamaModel,
  defaultHarnessModel,
  defaultHarnessModelFor,
  harnessOllamaModelId,
  mergeOllamaModels,
  mergeOllamaProviderModels,
  hermesTurnFields,
  wantsOllama,
} from '../src/ollama-models.js';

test('the Ollama mix leads with deepseek-v4.1-flash:1214', () => {
  assert.equal(OLLAMA_PROVIDER, 'ollama-cloud');
  assert.equal(DEFAULT_OLLAMA_MODEL, 'deepseek-v4.1-flash:1214');
  assert.equal(OLLAMA_MODELS[0], DEFAULT_OLLAMA_MODEL);
  assert.deepEqual([...OLLAMA_MODELS], [
    'deepseek-v4.1-flash:1214',
    'deepseek-v4.1-flash',
    'deepseek-v4.1-flash:1017',
    'deepseek-v4-pro:0813',
  ]);
});

test('each harness names the default Ollama model the way its picker does', () => {
  assert.equal(defaultHarnessModel('hermes'), 'deepseek-v4.1-flash:1214');
  assert.equal(defaultHarnessModel('codex'), 'deepseek-v4.1-flash:1214');
  assert.equal(defaultHarnessModel('claude-code'), 'deepseek-v4.1-flash:1214');
  assert.equal(defaultHarnessModel('pi'), 'deepseek-v4.1-flash:1214');
  assert.equal(defaultHarnessModel('opencode'), 'ollama-cloud/deepseek-v4.1-flash:1214');
  assert.equal(defaultHarnessModel('deepseek'), 'ollama-cloud::deepseek-v4.1-flash:1214');
  assert.equal(defaultHarnessModel('gemini'), null, 'Gemini CLI cannot call Ollama');
  assert.equal(defaultHarnessModelFor('opencode', false), null);
  assert.equal(harnessOllamaModelId('opencode', 'ollama-cloud/deepseek-v4-pro:0813'), 'ollama-cloud/deepseek-v4-pro:0813');
  assert.equal(bareOllamaModel('ollama-cloud::deepseek-v4.1-flash:1017'), 'deepseek-v4.1-flash:1017');
});

test('an empty harness model wants Ollama, except Hermes and Gemini', () => {
  assert.equal(wantsOllama('codex', null), true);
  assert.equal(wantsOllama('opencode', 'ollama-cloud/deepseek-v4.1-flash:1214'), true);
  assert.equal(wantsOllama('codex', 'gpt-6-astra'), false);
  assert.equal(wantsOllama('hermes', null), false);
  assert.equal(wantsOllama('gemini', null), false);
});

test('the picker lists the Ollama mix in front of the harness list', () => {
  const merged = mergeOllamaModels('opencode', [{ value: 'opencode/big-pickle', name: 'Big Pickle' }], 'opencode/big-pickle');
  assert.equal(merged.models[0]?.value, 'ollama-cloud/deepseek-v4.1-flash:1214');
  assert.ok(merged.models.some((m) => m.value === 'opencode/big-pickle'));
  assert.equal(merged.current, 'opencode/big-pickle', 'a model the harness already named stays current');
  const empty = mergeOllamaModels('codex', [{ value: 'gpt-6-astra', name: 'GPT' }], null);
  assert.equal(empty.current, 'deepseek-v4.1-flash:1214');
  const kept = mergeOllamaModels('codex', [{ value: 'gpt-6-astra', name: 'GPT' }], null, false);
  assert.equal(kept.current, null);
  assert.deepEqual(kept.models.map((m) => m.value), ['gpt-6-astra'], 'without a key the Ollama mix is not offered');
  assert.deepEqual(mergeOllamaModels('gemini', [{ value: 'gemini-3', name: 'Gemini' }], 'gemini-3').models.map((m) => m.value), ['gemini-3']);
  assert.deepEqual(mergeOllamaProviderModels(['qwen3']), ['deepseek-v4.1-flash:1214', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash:1017', 'deepseek-v4-pro:0813', 'qwen3']);
});

test('Hermes turns keep a saved provider, default the owner to Ollama, and leave other accounts on the engine default', () => {
  assert.deepEqual(hermesTurnFields('openai-codex', null, true), { model: 'hermes-agent', provider: 'openai-codex' });
  assert.deepEqual(hermesTurnFields(null, null, true), { model: 'deepseek-v4.1-flash:1214', provider: 'ollama-cloud' });
  assert.deepEqual(hermesTurnFields(null, null, false), { model: 'hermes-agent' });
  assert.deepEqual(hermesTurnFields('hq-free', 'deepseek-v4.1-flash:1214', false), { model: 'deepseek-v4.1-flash:1214', provider: 'hq-free' });
});
