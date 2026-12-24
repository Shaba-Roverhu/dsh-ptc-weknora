import { runtimeImport } from './runtime.js';

const { default: z } = await runtimeImport('@deepseek-ai/schemastery');
export const name = 'ptc-weknora-settings';

// Only profile-level volatile fields are exposed to DSH configuration forms.
// The secret itself belongs to DSH credentials, never to Config or the session.
export const Config = z.object({
  serverName: z.string().pattern(/^[a-zA-Z0-9_-]{1,32}$/).default('weknora-zcode').volatile(),
  url: z.string().pattern(/^(?:https?:\/\/[^\s@?#$\\]+)?$/i).default('').volatile(),
  auth: z.union(['bearer', 'api-key', 'none']).default('bearer').volatile(),
  credentialRef: z.string().pattern(/^(?:PTC_WEKNORA_[0-9a-f]{32})?$/).default('').volatile(),
  timeoutMs: z.number().step(1).min(1000).max(600000).default(60000).volatile(),
});

export function apply(ctx, config) {
  const listeners = new Set();
  const read = () => Object.fromEntries(Object.entries(config).map(([key, ref]) => [key, ref.get()]));
  ctx.provide('ptcWeKnoraSettings', {
    read,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  });
  ctx.on('loader/volatile-update', () => {
    const next = read();
    return Promise.all([...listeners].map(notify => notify(next)));
  });
  ctx.inject(['settings'], child => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber));
  });
}
