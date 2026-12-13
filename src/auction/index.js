// The auction system as one unit: database, engine, HTTP routes and Socket.IO. Kept apart from the
// Live Cricket score proxy; they only share the Express app, its security headers and rate limiter.
const fs = require('fs');
const path = require('path');
const { openDb } = require('./db');
const { createAuth } = require('./auth');
const { createEngine } = require('./engine');
const { createService } = require('./service');
const { createRoutes } = require('./routes');
const { attachSockets } = require('./socket');

function loadDemoPlayers(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')).players || [];
  } catch {
    return [];
  }
}

function createAuction({ dbFile = ':memory:', uploadsDir, rateLimit, limits, now = Date.now, setTimer, clearTimer, demoFile = path.join(__dirname, 'demo-players.json') } = {}) {
  const store = openDb(dbFile);
  const auth = createAuth({ q: store.q, now });
  const engine = createEngine({ store, now, ...(setTimer && { setTimer }), ...(clearTimer && { clearTimer }) });
  const service = createService({ store, engine, now, demoPlayers: loadDemoPlayers(demoFile) });
  let sockets = null;
  const router = createRoutes({
    store, auth, service, engine, now, rateLimit, limits,
    uploadsDir: uploadsDir || path.join(path.dirname(dbFile === ':memory:' ? path.join(__dirname, '..', '..', 'data', 'x') : dbFile), 'uploads'),
    onLogout: (userId) => sockets && sockets.disconnectUser(userId),
  });
  engine.recover();
  return {
    router,
    attach(httpServer) {
      sockets = attachSockets(httpServer, { auth, service, engine });
      return sockets.io;
    },
    store, engine, service, auth,
    close() {
      engine.stop();
      if (sockets) sockets.io.close();
      store.close();
    },
  };
}

module.exports = { createAuction };
