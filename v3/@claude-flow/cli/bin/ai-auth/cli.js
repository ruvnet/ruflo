import { parseArgs } from 'node:util';
import { AIAuthError, createAIAuth } from './index.js';

const usage = `ruflo ai-auth login chatgpt
ruflo ai-auth models chatgpt
ruflo ai-auth logout chatgpt
ruflo ai-auth generate <chatgpt|claude|local> --model NAME [--max-tokens N]

Pipe a UTF8 prompt on stdin (up to 64 KiB). Output is a single JSON object.
chatgpt  Use the selected ChatGPT plan. RUFLO_CHATGPT_ACCOUNT selects a profile.
         Set limits in ChatGPT Settings > Usage. No --max-tokens support.
claude   Use linked Claude Platform billing. Requires RUFLO_CLAUDE_ACCESS_TOKEN
         and RUFLO_CLAUDE_USER_PROFILE_ID from the trusted linking service.
local    Use an installed model on 127.0.0.1 (RUFLO_OLLAMA_PORT or 11434).
         Run the trusted Ollama server with OLLAMA_NO_CLOUD=1.
Claude and local output limits default to 512 tokens (1 to 8192). No fallback.
`;

async function readPrompt() {
  if (process.stdin.isTTY) throw new Error();
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 65536) throw new Error();
    chunks.push(chunk);
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
}

function clientFor(provider) {
  const env = process.env;
  if (provider === 'local')
    return createAIAuth({
      provider,
      port: env.RUFLO_OLLAMA_PORT === undefined ? 11434 : Number(env.RUFLO_OLLAMA_PORT),
    });
  if (provider === 'claude')
    return createAIAuth({
      provider,
      accessToken: env.RUFLO_CLAUDE_ACCESS_TOKEN,
      userProfileId: env.RUFLO_CLAUDE_USER_PROFILE_ID,
    });
  if (provider === 'chatgpt')
    return createAIAuth({
      provider,
      account: env.RUFLO_CHATGPT_ACCOUNT,
      onAuthorize(url) {
        process.stderr.write('Continue with ChatGPT in a private browser on this machine:\n' + url + '\n');
      },
    });
  throw new Error();
}

export async function runAIAuth(args) {
  try {
    if (!args.length || (args.length === 1 && ['--help', '-h'].includes(args[0]))) {
      process.stdout.write(usage);
      return 0;
    }
    const [action, provider, ...rest] = args;
    if (action === 'models' && provider === 'chatgpt' && !rest.length) {
      process.stdout.write(JSON.stringify(await clientFor(provider).models()) + '\n');
      return 0;
    }
    if (['login', 'logout'].includes(action) && provider === 'chatgpt' && !rest.length) {
      if (action === 'login' && !process.stderr.isTTY) {
        process.stderr.write(
          'ruflo ai-auth: Open a private terminal to sign in. Do not redirect the login URL.\n',
        );
        return 1;
      }
      const controller = new AbortController();
      const abort = () => controller.abort();
      process.once('SIGINT', abort);
      process.once('SIGTERM', abort);
      try {
        await clientFor(provider)[action]({ signal: controller.signal });
      } finally {
        process.off('SIGINT', abort);
        process.off('SIGTERM', abort);
      }
      process.stdout.write(JSON.stringify({ provider, action, ok: true }) + '\n');
      return 0;
    }
    if (action !== 'generate') throw new Error();
    const { values, tokens } = parseArgs({
      args: rest,
      tokens: true,
      options: {
        model: { type: 'string' },
        'max-tokens': { type: 'string' },
      },
    });
    if (tokens.length !== Object.keys(values).length || !values.model) throw new Error();
    const limit = values['max-tokens'];
    if (limit !== undefined && !/^[1-9]\d{0,3}$/.test(limit)) throw new Error();
    const client = clientFor(provider);
    const result = await client.generate({
      model: values.model,
      prompt: await readPrompt(),
      maxTokens: limit === undefined ? undefined : Number(limit),
    });
    process.stdout.write(JSON.stringify(result) + '\n');
    return 0;
  } catch (error) {
    // parseArgs and underlying network errors can quote secrets or prompt content.
    const message = error instanceof AIAuthError ? error.message : 'Invalid input. Run ruflo ai-auth --help.';
    process.stderr.write('ruflo ai-auth: ' + message + '\n');
    return 1;
  }
}
