// Node test preload. Lose exactly one acknowledged pairing write, without
// changing the request or giving the CLI a response it could persist.
const send = globalThis.fetch;
globalThis.fetch = async (...args) => {
  const response = await send(...args);
  if (response.ok && /\/api\/terminal\/(claim|worker)$/.test(response.url)) {
    await response.arrayBuffer();
    throw new TypeError('Simulated lost response');
  }
  // Simulate delivery slower than the activity timeout. The acknowledgement
  // was already committed, so the message read must have its own deadline.
  if (
    response.ok &&
    response.url.endsWith('/mcp') &&
    JSON.parse(args[1].body).params.name === 'wingman_read'
  ) {
    await new Promise((resolve) => setTimeout(resolve, 1200));
    args[1].signal.throwIfAborted();
  }
  return response;
};
