import { createAIAuth, beginClaudeLink, refreshClaudeLink, revokeClaudeLink } from '@ruvnet/ai-auth';
import { createAIAuth as cliFactory } from '../index.js';

async function usage() {
  const request = { model: 'model', prompt: 'hello' };
  const plan = createAIAuth({
    provider: 'chatgpt',
    onAuthorize: (url) => {
      void url;
    },
  });
  await plan.login();
  const mode: 'chatgpt-plan' = (await plan.generate(request)).billing;
  await plan.logout();
  // @ts-expect-error unsupported in ChatGPT plan mode
  await plan.generate({ ...request, maxTokens: 1 });
  // @ts-expect-error explicit customer authorization required
  createAIAuth({ provider: 'claude' });
  const operator = { clientId: 'clid_app', getClientAssertion: async () => 'example' };
  const link = await beginClaudeLink({
    ...operator,
    userProfileId: 'uprof_X',
    redirectUri: 'https://example.org/callback',
  });
  const { accessToken, userProfileId, expiresAt, refreshToken, connectionId } = await link.finish('callback');
  const claude = createAIAuth({ provider: 'claude', accessToken, userProfileId, expiresAt });
  await claude.generate({ ...request, maxTokens: 32 });
  if (refreshToken) await refreshClaudeLink({ ...operator, refreshToken, connectionId, userProfileId });
  await revokeClaudeLink({ ...operator, connectionId });
  return [mode, await cliFactory({ provider: 'local' }).generate(request)];
}
