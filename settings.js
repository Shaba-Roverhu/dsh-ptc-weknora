import { runtimeImport } from './runtime.js';

const { default: z } = await runtimeImport('@deepseek-ai/schemastery');
export const name = 'ptc-weknora-settings';

const CONNECTION_KEYS = ['serverName', 'url', 'auth', 'credentialRef', 'timeoutMs'];
const sameConnection = (a, b) => CONNECTION_KEYS.every(key => a[key] === b[key]);

// Only profile-level volatile fields are exposed to DSH configuration forms.
// The secret itself belongs to DSH credentials, never to Config or the session.
export const Config = z.object({
  serverName: z.string().pattern(/^[a-zA-Z0-9_-]{1,32}$/).default('weknora-zcode').volatile(),
  url: z.string().pattern(/^(?:https?:\/\/[^\s@?#$\\]+)?$/i).default('').volatile(),
  auth: z.union(['bearer', 'api-key', 'none']).default('bearer').volatile(),
  credentialRef: z.string().pattern(/^(?:PTC_WEKNORA_[0-9a-f]{32})?$/).default('').volatile(),
  timeoutMs: z.number().step(1).min(1000).max(600000).default(60000).volatile(),
  maxDocumentChunks: z.number().step(1).min(1).max(100000).default(100).volatile(),
  maxTaskChunks: z.number().step(1).min(1).max(1000000).default(300).volatile(),
  maxReadSeconds: z.number().step(1).min(1).max(3600).default(120).volatile(),
});

export function apply(ctx, config) {
  const listeners = new Set();
  const read = () => Object.fromEntries(Object.entries(config).map(([key, ref]) => [key, ref.get()]));
  let lastConnection = read();
  ctx.provide('ptcWeKnoraSettings', {
    read,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  });
  // Subscribers own the connection. A budget-only edit leaves it untouched, so
  // the connection is rebuilt only when one of its own fields has changed.
  ctx.on('loader/volatile-update', () => {
    const next = read();
    if (sameConnection(lastConnection, next)) return;
    lastConnection = next;
    return Promise.all([...listeners].map(notify => notify(next)));
  });
  ctx.inject(['settings'], child => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber));
  });
}
