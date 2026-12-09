import {afterEach, expect, it} from 'vitest';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fauxProvider} from '@earendil-works/pi-ai';
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager
} from '@earendil-works/pi-coding-agent';
import {SdkBackend} from '../src/sdk-backend.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

it('serializes the full session of a long linear conversation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi2web-session-'));
  cleanups.push(() => rmSync(dir, {recursive: true, force: true}));
  const faux = fauxProvider();
  const modelRuntime = await ModelRuntime.create({
    authPath: join(dir, 'auth.json'),
    modelsPath: null,
    refreshOnCreate: false
  });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({});
  const resourceLoader = new DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true
  } as any);
  await resourceLoader.reload();
  const sessionManager = SessionManager.inMemory(dir);
  // Each entry is the child of the previous one; a nested tree of this depth overflows JSON.stringify.
  for (let i = 0; i < 2000; i++)
    sessionManager.appendMessage({role: 'user', content: `message ${i}`, timestamp: i} as any);
  const {session} = await createAgentSession({
    cwd: dir,
    agentDir: dir,
    modelRuntime,
    model: faux.getModel(),
    sessionManager,
    settingsManager,
    resourceLoader
  });
  const backend = await SdkBackend.fromSession(session, 'agent-a', dir);
  cleanups.push(() => backend.dispose());

  const data = JSON.parse(JSON.stringify(await backend.getSession()));
  expect(data.entries.filter((e: any) => e.type === 'message')).toHaveLength(2000);
  expect(data.leafId).toBe(data.entries.at(-1).id);
});
