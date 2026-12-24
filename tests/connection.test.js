import test from 'node:test';
import assert from 'node:assert/strict';
import { connectionOptions, DEFAULT_TARGET } from '../connection.js';
import { gateReason, initialState, MCP_PREFIX } from '../state.js';

const credentialRef = `PTC_WEKNORA_${'c'.repeat(32)}`;
const config = { url: 'https://kb.example.org/mcp/one', auth: 'bearer', credentialRef, timeoutMs: 87000 };

test('reuse the current MCP without registering a duplicate or changing permissions', () => {
  const original = connectionOptions({ serverName: DEFAULT_TARGET });
  assert.equal(original.prefix, MCP_PREFIX);
  assert.equal(original.client, undefined);
  const { prefix } = connectionOptions({ serverName: 'custom-kb' });
  assert.equal(prefix, 'mcp__custom-kb__');
  assert.match(gateReason({ name: prefix + 'add_document' }, initialState({ id: 's' }), { mcpPrefix: prefix }), /绕过/);
});

test('direct mode supplies only credential templates to DSH, with a separate scoped service', () => {
  const { client, prefix, target } = connectionOptions(config);
  assert.equal(prefix, 'mcp__ptc-weknora__');
  assert.equal(client.transport, 'streamable-http');
  assert.equal(client.expandTemplates, true);
  assert.equal(client.toolCallTimeoutMs, 87000);
  assert.deepEqual(client.headers, { Authorization: 'Bearer ${credential:' + credentialRef + '}' });
  assert.deepEqual(connectionOptions({ ...config, auth: 'api-key' }).client.headers, { 'X-API-Key': '${credential:' + credentialRef + '}' });
  assert.deepEqual(connectionOptions({ ...config, auth: 'none', credentialRef: '' }).client.headers, {});
  assert.doesNotMatch(target, /example|one/);
  assert.equal(target, connectionOptions({ ...config, timeoutMs: 23000 }).target);
  assert.notEqual(target, connectionOptions({ ...config, url: config.url + '/two' }).target);
});

test('reject credentials in endpoints, substitution attempts and foreign references', () => {
  for (const url of ['file:///mcp', 'https://user@example.org/mcp', config.url + '?token=x', config.url + '#fragment', config.url + '/${credential:OTHER}']) {
    assert.throws(() => connectionOptions({ ...config, url }));
  }
  for (const ref of ['', 'OTHER_SERVICE', credentialRef + '}']) {
    assert.throws(() => connectionOptions({ ...config, credentialRef: ref }));
  }
});
