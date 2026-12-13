// Real-time layer. Connections authenticate with the same session cookie as the HTTP API; the
// handshake must come from this site's own origin. A socket only joins the rooms of a tournament
// the user is approved for, and every bid is re-checked by the engine against the database.
//
// Rooms per tournament (never shared between tournaments):
//   t:<id>:organizer, t:<id>:viewer   one view each, computed once per change
//   t:<id>:u:<userId>                 each owner gets a view with their own team's details
//   u:<userId>                        all of one user's sockets (to sign them out)
const { Server } = require('socket.io');

function attachSockets(httpServer, { auth, service, engine }) {
  const io = new Server(httpServer, {
    serveClient: true,
    maxHttpBufferSize: 10_000,
    // Refuse cross-site connections: cookies would otherwise be sent along with them.
    allowRequest: (req, cb) => {
      const origin = req.headers.origin;
      const host = req.headers.host;
      cb(null, !origin || origin === `http://${host}` || origin === `https://${host}`);
    },
  });

  io.use((socket, next) => {
    const user = auth.userFromCookie(socket.request.headers.cookie);
    if (!user) return next(new Error('Please log in.'));
    socket.data.user = user;
    next();
  });

  const reply = (ack, payload) => typeof ack === 'function' && ack(payload);
  const errorOf = (err) => ({ error: err.status ? err.message : 'Unexpected server error.' });

  io.on('connection', (socket) => {
    const user = socket.data.user;
    socket.join(`u:${user.id}`);
    let bidTimes = [];

    socket.on('join', (msg, ack) => {
      try {
        const tid = String(msg?.tournamentId || '');
        const { role } = service.requireAccess(tid, user);
        for (const room of socket.rooms) if (room.startsWith('t:')) socket.leave(room);
        socket.join(role === 'owner' ? `t:${tid}:u:${user.id}` : `t:${tid}:${role}`);
        socket.data.tournamentId = tid;
        socket.data.role = role;
        reply(ack, { ok: true, view: service.view(tid, user) });
      } catch (err) {
        reply(ack, errorOf(err));
      }
    });

    socket.on('bid', (msg, ack) => {
      try {
        const tid = String(msg?.tournamentId || '');
        if (!tid || tid !== socket.data.tournamentId || socket.data.role !== 'owner') {
          return reply(ack, { error: 'Only an approved owner who has joined this tournament can bid.' });
        }
        const t = Date.now();
        bidTimes = bidTimes.filter((x) => t - x < 1000);
        if (bidTimes.length >= 5) return reply(ack, { error: 'Too many bids at once. Slow down.' });
        bidTimes.push(t);
        reply(ack, { ok: true, bid: engine.placeBid(tid, user, { playerId: msg?.playerId, amount: msg?.amount }) });
      } catch (err) {
        reply(ack, errorOf(err));
      }
    });
  });

  // After any change in a tournament, push a fresh view to each audience of that tournament only.
  engine.onChange((tid, event) => {
    const t = service.access(tid, null).t;
    if (!t) return;
    const send = (room, user) => {
      if (!io.sockets.adapter.rooms.get(room)?.size) return;
      try {
        io.to(room).emit('update', { event, view: service.view(tid, user) });
      } catch { /* user lost access meanwhile: they get nothing */ }
    };
    const organizer = { id: t.organizer_id, role: 'organizer', name: '' };
    send(`t:${tid}:organizer`, organizer);
    const anyViewer = service.firstViewer(tid);
    if (anyViewer) send(`t:${tid}:viewer`, anyViewer);
    for (const o of service.owners(tid)) send(`t:${tid}:u:${o.id}`, o);
    if (event.userId) io.to(`u:${event.userId}`).emit('membership', { tournamentId: tid });
  });

  return {
    io,
    disconnectUser: (userId) => io.in(`u:${userId}`).disconnectSockets(true),
  };
}

module.exports = { attachSockets };
