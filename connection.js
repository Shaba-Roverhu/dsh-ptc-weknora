import { createHash } from 'node:crypto';
import { runtimeImport } from './runtime.js';

export const DEFAULT_TARGET = 'weknora-zcode';
const DIRECT = 'ptc-weknora';
export const DIRECT_PREFIX = `mcp__${DIRECT}__`;

// A blank endpoint reuses an existing DSH server. Never send a token to a
// different endpoint on failure, or persist the endpoint in session records.
export function connectionOptions({ serverName, url, auth, credentialRef, timeoutMs }) {
  if (!url) return { prefix: `mcp__${serverName}__`, target: serverName };
  if (!/^https?:\/\/[^\s@?#$\\]+$/i.test(url) || !URL.canParse(url)) {
    throw new Error('请填写不含凭据、参数或片段的 WeKnora MCP 地址。');
  }
  const endpoint = new URL(url);
  if (auth !== 'none' && !/^PTC_WEKNORA_[0-9a-f]{32}$/.test(credentialRef)) {
    throw new Error('请在插件配置中填写 WeKnora 凭据。');
  }
  const secret = '${credential:' + credentialRef + '}';
  const headers = auth === 'none' ? {} : auth === 'api-key' ? { 'X-API-Key': secret } : { Authorization: `Bearer ${secret}` };
  return {
    prefix: DIRECT_PREFIX,
    target: 'http:' + createHash('sha256').update(endpoint.href).digest('hex'),
    client: {
      serverName: DIRECT, transport: 'streamable-http', url: endpoint.href, headers,
      expandTemplates: true, toolCallTimeoutMs: timeoutMs, startupTimeoutMs: Math.min(15000, timeoutMs),
    },
  };
}

// The MCP host and its children live in this preset, not on the global tools registry.
// Invalidate the old selection before awaiting shutdown, including during rapid edits.
export async function connect(ctx, settings) {
  let current, host, instance, stopped = false, unsafe = false;
  let pending = Promise.resolve();
  function change(config) {
    let next;
    try { next = connectionOptions(config); }
    catch {
      // Even a malformed manual edit must retire the previous connection.
      next = { prefix: DIRECT_PREFIX, target: 'invalid:', error: '请在插件配置中检查 WeKnora 地址和认证信息。' };
    }
    current = next;
    pending = pending.then(async () => {
      if (instance) {
        const closed = await instance.dispose();
        instance = undefined;
        unsafe = !!closed && (!closed.closeConfirmed || !!closed.cleanupError);
      }
      if (stopped || next !== current || !next.client) return;
      if (unsafe) throw new Error('WeKnora 旧连接未完全关闭。');
      if (!host) {
        const { McpClientHost } = await runtimeImport('@deepseek-ai/dsh-mcp-client');
        if (stopped || next !== current) return;
        host = new McpClientHost(ctx.isolate('mcpClientHost'));
      }
      instance = host.mount(host.validate(next.client, ['ptc-weknora']));
      next.handle = await instance.ready;
    }).catch(() => {
      if (!stopped) ctx.logger.warn('WeKnora 连接未就绪，请检查插件配置，必要时重启 DSH。');
    });
    return pending;
  }
  ctx.effect(() => {
    const unsubscribe = settings.subscribe(change);
    return () => { stopped = true; unsubscribe(); };
  });
  await change(settings.read());
  return () => current;
}
