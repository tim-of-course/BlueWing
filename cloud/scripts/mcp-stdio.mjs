// Let a stdio host use Bluewing's stateless HTTP MCP server. Load the endpoint
// and its scoped key together so neither argv nor a prompt carries a secret.
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

function configuration() {
  try {
    const { url, token } = JSON.parse(readFileSync(process.argv[2], 'utf8'));
    const target = new URL(url);
    const local =
      target.protocol === 'http:' &&
      ['127.0.0.1', 'localhost'].includes(target.hostname);
    if (
      (target.protocol === 'https:' || local) &&
      !target.username &&
      !target.password &&
      target.pathname === '/mcp' &&
      typeof token === 'string' &&
      /^bwm_[A-Za-z0-9_-]+$/.test(token)
    )
      return { target, token };
  } catch {
    // JSON and URL parser errors can include part of the credential.
  }
  throw new Error(
    'Supply a private JSON file with the MCP URL and a Bluewing connection key.',
  );
}

const { target, token } = configuration();
const host = new StdioServerTransport();
const remote = new StreamableHTTPClientTransport(target, {
  requestInit: { headers: { authorization: 'Bearer ' + token } },
  fetch: (input, init) => fetch(input, { ...init, redirect: 'error' }),
});
const reply = (message) => host.send(message).catch(() => remote.close());
function failure(error) {
  // Never echo an HTTP body or a URL into the agent's conversation.
  const status = error.status ?? error.data?.status ?? error.code;
  if (status === 429)
    return {
      code: -32000,
      message:
        'Bluewing request limit reached. Wait 60 seconds, then retry the same request. Keep the same operation ID for writes.',
      data: { status, retryAfterSeconds: 60 },
    };
  return {
    code: -32603,
    message:
      status === 401 || status === 403
        ? 'Bluewing denied access. Check the project connection key.'
        : 'Bluewing MCP request failed. Check connectivity and retry writes with the same operation ID.',
  };
}
remote.onmessage = (message) => {
  if (message.result?.protocolVersion)
    remote.setProtocolVersion(message.result.protocolVersion);
  void reply(message);
};
host.onmessage = (message) => {
  void remote.send(message).catch((error) => {
    if (message.id === undefined || !message.method) return;
    void reply({
      jsonrpc: '2.0',
      id: message.id,
      error: failure(error),
    });
  });
};
host.onclose = () => void remote.close();
await remote.start();
await host.start();
