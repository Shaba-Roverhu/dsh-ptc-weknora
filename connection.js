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

// Expose only local labels and counts, never transport errors, credentials or URLs.
export function connectionIssue(selected) {
  if (!selected.client) return '请检查复用的 MCP 服务、工具名称和权限。';
  if (selected.waiting) return '正在等待 DSH 凭据服务，就绪后会自动连接。';
  const status = selected.handle?.current();
  switch (status?.state) {
    case 'waiting-credentials': return '凭据缺失或未配置，请检查插件凭据。';
    case 'waiting-authorization': return '正在等待授权。';
    case 'connecting': return '直连正在建立。';
    case 'closed': return '直连已关闭。';
    case 'connected': return status.toolCount === 0 ? '直连已建立，但未同步到工具。'
      : `直连已同步 ${status.toolCount} 个工具，请检查工具绑定和权限。`;
    case 'reconnecting':
    case 'failed': {
      const reason = /timeout|timed out/i.test(status.lastError) ? '连接超时' : '连接或工具同步失败';
      return reason + (status.state === 'reconnecting' ? '，正在重连。' : '，请检查插件配置。');
    }
    default: return '正在初始化直连。';
  }
}

// The MCP host and its children live in this preset, not on the global tools registry.
// Invalidate the old selection before awaiting shutdown, including during rapid edits.
export async function connect(ctx, settings) {
  let current, host, instance, stopped = false, unsafe = false;
  let credentialsReady = ctx.get('credentials') !== undefined;
  let pending = Promise.resolve();
  function change(config) {
    let next;
    try { next = connectionOptions(config); }
    catch {
      // Even a malformed manual edit must retire the previous connection.
      next = { prefix: DIRECT_PREFIX, target: 'invalid:', error: '请在插件配置中检查 WeKnora 地址和认证信息。' };
    }
    if (next.client && config.auth !== 'none' && !credentialsReady) next.waiting = true;
    current = next;
    pending = pending.then(async () => {
      if (instance) {
        const closed = await instance.dispose();
        instance = undefined;
        unsafe = !!closed && (!closed.closeConfirmed || !!closed.cleanupError);
      }
      if (stopped || next !== current || !next.client || next.waiting) return;
      if (unsafe) {
        next.error = 'WeKnora 旧连接未完全关闭，请重启 DSH。';
        return;
      }
      if (!host) {
        const { McpClientHost } = await runtimeImport('@deepseek-ai/dsh-mcp-client');
        if (stopped || next !== current) return;
        host = new McpClientHost(ctx.isolate('mcpClientHost'));
      }
      instance = host.mount(host.validate(next.client, ['ptc-weknora']));
      next.handle = await instance.ready;
    }).catch(error => {
      if (stopped || next !== current) return;
      next.error = error?.code === 'MCP_CREDENTIALS_UNAVAILABLE' ? 'WeKnora 凭据服务不可用。'
        : 'WeKnora 直连初始化失败，请检查 MCP 配置和运行时。';
      ctx.logger.warn(next.error);
    });
    return pending;
  }
  ctx.effect(() => {
    const unsubscribe = settings.subscribe(change);
    return () => { stopped = true; unsubscribe(); };
  });
  // Only authenticated direct clients depend on this optional service. Rebuild
  // from live settings on both activation and removal, even without a config edit.
  function credentialsChanged(ready) {
    if (stopped || credentialsReady === ready) return;
    credentialsReady = ready;
    const config = settings.read();
    if (config.url && config.auth !== 'none') return change(config);
  }
  ctx.inject(['credentials'], function weknoraCredentials(child) {
    child.effect(() => () => credentialsChanged(false));
    return credentialsChanged(true);
  });
  await change(settings.read());
  return () => current;
}
