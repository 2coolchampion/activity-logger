import { createServer } from 'node:net';

const host = '127.0.0.1';

export async function port() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, host, resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing TCP port');
  await new Promise<void>(resolve => server.close(() => resolve()));
  return String(address.port);
}
