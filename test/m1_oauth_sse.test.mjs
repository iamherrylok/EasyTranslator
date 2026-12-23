import assert from 'node:assert/strict';
import test from 'node:test';
import * as esbuild from 'esbuild';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';

// Bundle pure TypeScript modules to temp ESM files for Node test runner
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'et-test-'));

async function importTs(relPath) {
  const outFile = path.join(tmpDir, path.basename(relPath, '.ts') + '.mjs');
  await esbuild.build({
    entryPoints: [path.resolve(relPath)],
    outfile: outFile,
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
  });
  return import(pathToFileURL(outFile).href);
}

test('PKCE challenge and OAuth authorize URL match OpenAI Sign in with ChatGPT spec', async () => {
  const auth = await importTs('src/background/auth.ts');

  const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  const challenge = await auth.createPkceChallenge(verifier);
  // RFC 7636 Appendix B test vector!
  assert.equal(challenge, 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');

  const url = new URL(
    auth.buildAuthorizeUrl({
      clientId: 'dynamic_agent_client',
      hostId: 'urn:uuid:11111111-2222-4333-8444-555555555555',
      state: 'state_xyz',
      nonce: 'nonce_abc',
      codeChallenge: challenge,
    })
  );

  assert.equal(url.origin + url.pathname, 'https://auth.openai.com/api/accounts/authorize');
  assert.equal(url.searchParams.get('client_id'), 'dynamic_agent_client');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('resource'), 'https://api.openai.com/v1');
  assert.equal(url.searchParams.get('nonce'), 'nonce_abc');
  assert.ok(url.searchParams.get('scope')?.includes('chatgpt.tokens.use.direct'));
  assert.equal(url.searchParams.get('ext_agent_host_id'), 'urn:uuid:11111111-2222-4333-8444-555555555555');
});

test('JWT payload decoder & issued oaiapp_ client_id resolution', async () => {
  const auth = await importTs('src/background/auth.ts');
  const header = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({ sub: 'u1', email: 'pro@example.com', aud: 'oaiapp_abc123' })
  ).toString('base64url');
  const fakeJwt = `${header}.${payload}.sig`;

  const user = auth.extractUserFromTokens(fakeJwt);
  assert.equal(user?.email, 'pro@example.com');
  assert.equal(
    auth.resolveIssuedClientId(null, 'dynamic_agent_client', fakeJwt),
    'oaiapp_abc123'
  );
  assert.equal(
    auth.resolveIssuedClientId('oaiapp_from_cb', 'dynamic_agent_client', fakeJwt),
    'oaiapp_from_cb'
  );
});

test('OpenAI /v1/models extraction and /v1/responses SSE parsing', async () => {
  const openai = await importTs('src/background/openai.ts');

  const models = openai.extractModelsFromPayload({
    models: [
      { slug: 'hidden-internal', visibility: 'hide' },
      { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] },
      { slug: 'gpt-5.6-luna', display_name: 'GPT-5.6-Luna', visibility: 'list', supported_reasoning_levels: [{ effort: 'none' }] },
      { slug: 'gpt-6-luna', display_name: 'GPT-6-Luna', visibility: 'list', supported_reasoning_levels: [{ effort: 'none' }, { effort: 'low' }] },
    ],
  });
  assert.deepEqual(models, [
    { id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra', minReasoningEffort: 'low' },
    { id: 'gpt-5.6-luna', name: 'GPT-5.6-Luna', minReasoningEffort: 'none' },
    { id: 'gpt-6-luna', name: 'GPT-6-Luna', minReasoningEffort: 'none' },
  ]);
  assert.equal(openai.pickDefaultModel(models), 'gpt-6-luna');
  assert.deepEqual(openai.buildResponsesBody('gpt-6.3-astra', 'sys', 'hi').reasoning, { effort: 'low' });
  assert.deepEqual(openai.buildResponsesBody('gpt-6-luna', 'sys', 'hi').reasoning, { effort: 'none' });

  const state = openai.createSseParseState();
  openai.feedSseChunk(
    state,
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"好的设计"}\n\n'
  );
  openai.feedSseChunk(
    state,
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"是尽可能少的设计。"}\n\n'
  );
  openai.feedSseChunk(
    state,
    'event: response.completed\ndata: {"type":"response.completed","response":{"output":[{"content":[{"type":"output_text","text":"好的设计是尽可能少的设计。"}]}]}}\n\n'
  );

  assert.equal(state.error, null);
  assert.equal(state.completedText, '好的设计是尽可能少的设计。');

  // Smart default reasoning floor per model family (0 wasted 400 probes)
  assert.deepEqual(openai.buildResponsesBody('gpt-5.2', 'sys', 'hi').reasoning, { effort: 'none' });
  assert.deepEqual(openai.buildResponsesBody('gpt-5-mini', 'sys', 'hi').reasoning, { effort: 'minimal' });
  assert.deepEqual(openai.buildResponsesBody('o4-mini', 'sys', 'hi').reasoning, { effort: 'low' });
  assert.equal('reasoning' in openai.buildResponsesBody('gpt-4o', 'sys', 'hi'), false);
  assert.equal('reasoning' in openai.buildResponsesBody('gpt-4.1-mini', 'sys', 'hi'), false);

  assert.equal(
    openai.nextReasoningEffort(
      'none',
      new openai.OpenAiApiError("Unsupported parameter: 'reasoning' is not supported with this model.", 400, 'unsupported_parameter')
    ),
    null
  );
  assert.equal(
    openai.nextReasoningEffort(
      'none',
      new openai.OpenAiApiError("Unsupported value: 'none'. Supported values are: 'low', 'medium', 'high'.", 400)
    ),
    'low'
  );
  assert.equal(
    openai.isReasoningParamError(new openai.OpenAiApiError('Rate limit exceeded', 429)),
    false
  );
});

test('Shortcut formatting and keyboard event normalization', async () => {
  const types = await importTs('src/shared/types.ts');
  assert.equal(types.formatShortcutDisplay('Alt+T'), 'Alt + T');
  assert.equal(
    types.normalizeShortcutEvent({
      key: 't',
      code: 'KeyT',
      altKey: true,
      ctrlKey: false,
      shiftKey: false,
      metaKey: false,
    }),
    'Alt+T'
  );
  assert.equal(
    types.normalizeShortcutEvent({
      key: 'Alt',
      code: 'AltLeft',
      altKey: true,
      ctrlKey: false,
      shiftKey: false,
      metaKey: false,
    }),
    null
  );
});
