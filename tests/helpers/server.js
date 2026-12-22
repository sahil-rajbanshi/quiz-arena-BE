import http from 'node:http';
import { Server } from 'socket.io';
import { createApp } from '../../src/app.js';
import { initSockets } from '../../src/sockets/index.js';

export async function startTestServer() {
  const app = createApp();
  const httpServer = http.createServer(app);
  const io = new Server(httpServer, {
    cors: { origin: true },
    pingInterval: 25000,
    pingTimeout: 20000,
  });

  initSockets(io);

  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address();

  return {
    app,
    io,
    httpServer,
    url: `http://127.0.0.1:${port}`,
    async close() {
      await new Promise((resolve) => io.close(resolve));
    },
  };
}
