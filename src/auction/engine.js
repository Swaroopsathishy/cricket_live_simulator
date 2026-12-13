// The auction engine. All state lives in the database, per tournament; the only thing held in memory
// is one countdown timer per tournament (a Map keyed by tournament id), rebuilt from the database
// on start-up. The server clock alone decides when bidding closes and who wins.
//
// Concurrency: each operation is a synchronous BEGIN IMMEDIATE transaction (see db.js). Node runs
// one at a time, so two simultaneous bids are applied one after the other: the second is checked
// against the first one's result and is rejected if it is no longer higher.

class AuctionError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function createEngine({ store, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const { q, tx, audit } = store;
  const timers = new Map();
  const listeners = [];
  const emit = (tid, event) => listeners.forEach((fn) => fn(tid, event));

  const tournament = (tid) => q('SELECT * FROM tournaments WHERE id = ?').get(tid);
  const auctionRow = (tid) => q('SELECT * FROM auctions WHERE tournament_id = ?').get(tid);

  // Every organizer action re-checks ownership here, not only in the routes.
  function ownTournament(tid, user) {
    const t = tournament(tid);
    if (!t) throw new AuctionError('Tournament not found.', 404);
    if (!user || user.role !== 'organizer' || t.organizer_id !== user.id) throw new AuctionError('Only this tournament\'s organizer can do that.', 403);
    return t;
  }

  function squadStats(tid, teamId, homeCountry) {
    const rows = q("SELECT country, category FROM players WHERE tournament_id = ? AND sold_team_id = ? AND status = 'sold'").all(tid, teamId);
    const byCategory = {};
    let overseas = 0;
    for (const r of rows) {
      byCategory[r.category] = (byCategory[r.category] || 0) + 1;
      if (homeCountry && r.country.toLowerCase() !== homeCountry.toLowerCase()) overseas++;
    }
    return { count: rows.length, overseas, byCategory };
  }

  // Cheapest player still available, other than the one on the block: what each empty squad place
  // will cost at least. Used to keep enough budget to reach the minimum squad size.
  const cheapestOther = (tid, playerId) => q("SELECT MIN(base_price) AS p FROM players WHERE tournament_id = ? AND id != ? AND status IN ('pending', 'unsold')").get(tid, playerId).p || 0;

  function schedule(tid) {
    clearTimer(timers.get(tid));
    timers.delete(tid);
    const t = tournament(tid);
    const a = auctionRow(tid);
    if (!t || t.status !== 'live' || !a || !a.player_id || !a.ends_at) return;
    timers.set(tid, setTimer(() => fire(tid), Math.max(0, a.ends_at - now())));
  }

  // A timer callback must never throw: that would crash the process and every auction with it.
  // closeLot is one transaction that re-checks its state, so retrying after a database error is safe.
  function fire(tid) {
    timers.delete(tid);
    try {
      tick(tid);
    } catch (err) {
      console.error(`[auction] closing the lot of tournament ${tid} failed (${err.message}); retrying in 2 s`);
      timers.set(tid, setTimer(() => fire(tid), 2000));
    }
  }

  // Closes the lot when its countdown has run out (or when forced by the organizer).
  function closeLot(tid, { force = null, userId = null, reason = '' } = {}) {
    const result = tx(() => {
      const a = auctionRow(tid);
      if (!a || !a.player_id) return null;
      if (!force && (!a.ends_at || a.ends_at > now())) return null; // still running, or paused
      const player = q('SELECT * FROM players WHERE id = ?').get(a.player_id);
      const at = now();
      let out;
      if (force === 'sell' && !a.current_team_id) throw new AuctionError('Nobody has bid on this player: mark them unsold instead.', 409);
      if (force === 'unsold' || !a.current_team_id) {
        q("UPDATE players SET status = 'unsold' WHERE id = ?").run(player.id);
        out = { type: 'unsold', player: { id: player.id, name: player.name } };
        audit(tid, userId, 'player_unsold', { playerId: player.id, player: player.name, lotNo: a.lot_no, manual: Boolean(force), reason }, at);
      } else {
        const team = q('SELECT * FROM teams WHERE id = ?').get(a.current_team_id);
        q('INSERT INTO purchases (tournament_id, player_id, team_id, price, created_at) VALUES (?, ?, ?, ?, ?)').run(tid, player.id, team.id, a.current_bid, at);
        q('UPDATE teams SET remaining_budget = remaining_budget - ? WHERE id = ?').run(a.current_bid, team.id);
        q("UPDATE players SET status = 'sold', sold_team_id = ?, sold_price = ? WHERE id = ?").run(team.id, a.current_bid, player.id);
        out = { type: 'sold', player: { id: player.id, name: player.name }, team: { id: team.id, name: team.name }, price: a.current_bid };
        audit(tid, userId, 'player_sold', { playerId: player.id, player: player.name, teamId: team.id, team: team.name, price: a.current_bid, lotNo: a.lot_no, manual: Boolean(force), reason }, at);
      }
      q('UPDATE auctions SET player_id = NULL, current_bid = NULL, current_team_id = NULL, ends_at = NULL, paused_remaining_ms = NULL WHERE tournament_id = ?').run(tid);
      return out;
    });
    if (result) {
      schedule(tid);
      emit(tid, result);
    }
    return result;
  }

  const tick = (tid) => closeLot(tid);

  function placeBid(tid, user, { playerId, amount }) {
    const result = tx(() => {
      const t = tournament(tid);
      if (!t) throw new AuctionError('Tournament not found.', 404);
      if (!user || user.role !== 'owner') throw new AuctionError('Only team owners can bid.', 403);
      const team = q(`SELECT tm.* FROM teams tm JOIN memberships m ON m.team_id = tm.id
                      WHERE tm.tournament_id = ? AND tm.owner_user_id = ? AND m.user_id = ? AND m.tournament_id = ? AND m.status = 'approved'`).get(tid, user.id, user.id, tid);
      if (!team) throw new AuctionError('You are not an approved owner of a team in this tournament.', 403);
      if (t.status !== 'live') throw new AuctionError(t.status === 'paused' ? 'The auction is paused.' : 'The auction is not running.', 409);
      const a = auctionRow(tid);
      if (!a || !a.player_id) throw new AuctionError('No player is up for bidding right now.', 409);
      if (Number(playerId) !== a.player_id) throw new AuctionError('That player is no longer up for bidding.', 409);
      if (!a.ends_at || a.ends_at <= now()) throw new AuctionError('Bidding for this player has closed.', 409);
      if (a.current_team_id === team.id) throw new AuctionError('Your team already has the highest bid.', 409);
      const value = Number(amount);
      if (!Number.isSafeInteger(value) || value <= 0) throw new AuctionError('The bid must be a whole amount.', 400);
      const player = q('SELECT * FROM players WHERE id = ?').get(a.player_id);
      const floor = a.current_bid === null ? player.base_price : a.current_bid + t.min_increment;
      if (value < floor) throw new AuctionError(`The bid must be at least ${floor}.`, 400);
      const ceiling = t.max_increment === null ? null : (a.current_bid === null ? player.base_price : a.current_bid) + t.max_increment;
      if (ceiling !== null && value > ceiling) throw new AuctionError(`The bid can be at most ${ceiling} (maximum raise ${t.max_increment}).`, 400);
      const stats = squadStats(tid, team.id, t.home_country);
      if (stats.count >= t.max_squad) throw new AuctionError(`Your squad is full (${t.max_squad} players).`, 409);
      if (t.max_overseas !== null && t.home_country && player.country.toLowerCase() !== t.home_country.toLowerCase() && stats.overseas >= t.max_overseas) {
        throw new AuctionError(`Your team already has the maximum of ${t.max_overseas} overseas players.`, 409);
      }
      const limit = JSON.parse(t.category_limits)[player.category];
      if (Number.isInteger(limit) && (stats.byCategory[player.category] || 0) >= limit) throw new AuctionError(`Your team already has the maximum of ${limit} category ${player.category} players.`, 409);
      if (value > team.remaining_budget) throw new AuctionError(`Not enough budget: your team has ${team.remaining_budget} left.`, 409);
      const placesLeft = Math.max(0, t.min_squad - (stats.count + 1));
      const reserve = placesLeft * cheapestOther(tid, player.id);
      if (value > team.remaining_budget - reserve) {
        throw new AuctionError(`Not enough budget: your team must keep ${reserve} to complete the minimum squad of ${t.min_squad}, so it can bid at most ${team.remaining_budget - reserve}.`, 409);
      }
      const at = now();
      q('INSERT INTO bids (tournament_id, lot_no, player_id, team_id, user_id, amount, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(tid, a.lot_no, player.id, team.id, user.id, value, at);
      q('UPDATE auctions SET current_bid = ?, current_team_id = ?, ends_at = ? WHERE tournament_id = ?').run(value, team.id, at + t.countdown_seconds * 1000, tid);
      return { type: 'bid', player: { id: player.id, name: player.name }, team: { id: team.id, name: team.name }, amount: value };
    });
    schedule(tid);
    emit(tid, result);
    return result;
  }

  function start(tid, user) {
    tx(() => {
      const t = ownTournament(tid, user);
      if (t.status !== 'setup') throw new AuctionError('The auction has already been started.', 409);
      const players = q('SELECT COUNT(*) AS n FROM players WHERE tournament_id = ?').get(tid).n;
      if (!players) throw new AuctionError('Import players before starting the auction.', 409);
      const owned = q('SELECT COUNT(*) AS n FROM teams WHERE tournament_id = ? AND owner_user_id IS NOT NULL').get(tid).n;
      if (owned < 2) throw new AuctionError('At least two teams need an approved owner before the auction can start.', 409);
      q("UPDATE tournaments SET status = 'live' WHERE id = ?").run(tid);
      q('INSERT INTO auctions (tournament_id, started_at) VALUES (?, ?) ON CONFLICT (tournament_id) DO UPDATE SET started_at = excluded.started_at').run(tid, now());
      audit(tid, user.id, 'auction_started', { players }, now());
    });
    emit(tid, { type: 'status', status: 'live' });
  }

  function pause(tid, user) {
    tx(() => {
      const t = ownTournament(tid, user);
      if (t.status !== 'live') throw new AuctionError('The auction is not running.', 409);
      const a = auctionRow(tid);
      if (a.player_id && a.ends_at) {
        q('UPDATE auctions SET paused_remaining_ms = ?, ends_at = NULL WHERE tournament_id = ?').run(Math.max(0, a.ends_at - now()), tid);
      }
      q("UPDATE tournaments SET status = 'paused' WHERE id = ?").run(tid);
      audit(tid, user.id, 'auction_paused', {}, now());
    });
    schedule(tid);
    emit(tid, { type: 'status', status: 'paused' });
  }

  function resume(tid, user) {
    tx(() => {
      const t = ownTournament(tid, user);
      if (t.status !== 'paused') throw new AuctionError('The auction is not paused.', 409);
      const a = auctionRow(tid);
      if (a.player_id) {
        // Give bidders at least 5 s to react after a pause, however little time was left.
        q('UPDATE auctions SET ends_at = ?, paused_remaining_ms = NULL WHERE tournament_id = ?').run(now() + Math.max(a.paused_remaining_ms || 0, 5000), tid);
      }
      q("UPDATE tournaments SET status = 'live' WHERE id = ?").run(tid);
      audit(tid, user.id, 'auction_resumed', {}, now());
    });
    schedule(tid);
    emit(tid, { type: 'status', status: 'live' });
  }

  function end(tid, user) {
    tx(() => {
      const t = ownTournament(tid, user);
      if (!['live', 'paused'].includes(t.status)) throw new AuctionError('The auction is not running.', 409);
      const a = auctionRow(tid);
      if (a.player_id) {
        // A lot still open when the auction ends is withdrawn, not sold: the countdown did not finish.
        q("UPDATE players SET status = 'pending' WHERE id = ?").run(a.player_id);
        q('UPDATE auctions SET player_id = NULL, current_bid = NULL, current_team_id = NULL, ends_at = NULL, paused_remaining_ms = NULL WHERE tournament_id = ?').run(tid);
      }
      q("UPDATE tournaments SET status = 'ended' WHERE id = ?").run(tid);
      q('UPDATE auctions SET ended_at = ? WHERE tournament_id = ?').run(now(), tid);
      audit(tid, user.id, 'auction_ended', { withdrawnPlayerId: a.player_id || null }, now());
    });
    schedule(tid);
    emit(tid, { type: 'status', status: 'ended' });
  }

  // Puts a player on the block: the chosen one, or the next pending player in dataset order.
  function next(tid, user, playerId) {
    const out = tx(() => {
      const t = ownTournament(tid, user);
      if (t.status !== 'live') throw new AuctionError(t.status === 'paused' ? 'Resume the auction first.' : 'The auction is not running.', 409);
      const a = auctionRow(tid);
      if (a.player_id) throw new AuctionError('A player is already up for bidding.', 409);
      const player = playerId !== undefined && playerId !== null && playerId !== ''
        ? q("SELECT * FROM players WHERE id = ? AND tournament_id = ? AND status IN ('pending', 'unsold')").get(Number(playerId), tid)
        : q("SELECT * FROM players WHERE tournament_id = ? AND status = 'pending' ORDER BY order_no, id LIMIT 1").get(tid);
      if (!player) {
        throw new AuctionError(playerId ? 'That player is not available for auction.' : 'No players are left. Re-auction the unsold players, or end the auction.', 409);
      }
      q("UPDATE players SET status = 'on_block' WHERE id = ?").run(player.id);
      q('UPDATE auctions SET lot_no = lot_no + 1, player_id = ?, current_bid = NULL, current_team_id = NULL, ends_at = ?, paused_remaining_ms = NULL WHERE tournament_id = ?')
        .run(player.id, now() + t.countdown_seconds * 1000, tid);
      audit(tid, user.id, 'lot_started', { playerId: player.id, player: player.name, reauction: player.status === 'unsold' }, now());
      return { type: 'lot', player: { id: player.id, name: player.name } };
    });
    schedule(tid);
    emit(tid, out);
    return out;
  }

  // Manual resolution of the current lot, recorded in the audit log with a reason.
  // Order: who may do it (403), then the reason (400), then the auction state (409). Nothing is written
  // until closeLot's transaction, so a refused action changes nothing.
  function sellNow(tid, user, reason) {
    ownTournament(tid, user);
    const why = manualReason(reason);
    if (!auctionRow(tid)?.player_id) throw new AuctionError('No player is up for bidding.', 409);
    return closeLot(tid, { force: 'sell', userId: user.id, reason: why });
  }
  function unsoldNow(tid, user, reason) {
    ownTournament(tid, user);
    const why = manualReason(reason);
    if (!auctionRow(tid)?.player_id) throw new AuctionError('No player is up for bidding.', 409);
    return closeLot(tid, { force: 'unsold', userId: user.id, reason: why });
  }

  function withdraw(tid, user, reason) {
    const why = requireReason(reason);
    tx(() => {
      ownTournament(tid, user);
      const a = auctionRow(tid);
      if (!a?.player_id) throw new AuctionError('No player is up for bidding.', 409);
      q("UPDATE players SET status = 'pending' WHERE id = ?").run(a.player_id);
      q('UPDATE auctions SET player_id = NULL, current_bid = NULL, current_team_id = NULL, ends_at = NULL, paused_remaining_ms = NULL WHERE tournament_id = ?').run(tid);
      audit(tid, user.id, 'lot_withdrawn', { playerId: a.player_id, highestBid: a.current_bid, reason: why }, now());
    });
    schedule(tid);
    emit(tid, { type: 'withdrawn' });
  }

  // Undo a completed sale: refund the team and return the player to the unsold list.
  function reverseSale(tid, user, playerId, reason) {
    const why = requireReason(reason);
    const out = tx(() => {
      const t = ownTournament(tid, user);
      if (t.status === 'setup') throw new AuctionError('The auction has not started.', 409);
      const player = q("SELECT * FROM players WHERE id = ? AND tournament_id = ? AND status = 'sold'").get(Number(playerId), tid);
      if (!player) throw new AuctionError('That player has not been sold in this tournament.', 404);
      q('UPDATE purchases SET reversed_at = ? WHERE tournament_id = ? AND player_id = ? AND reversed_at IS NULL').run(now(), tid, player.id);
      q('UPDATE teams SET remaining_budget = remaining_budget + ? WHERE id = ? AND tournament_id = ?').run(player.sold_price, player.sold_team_id, tid);
      q("UPDATE players SET status = 'unsold', sold_team_id = NULL, sold_price = NULL WHERE id = ?").run(player.id);
      audit(tid, user.id, 'sale_reversed', { playerId: player.id, player: player.name, teamId: player.sold_team_id, refunded: player.sold_price, reason: why }, now());
      return { type: 'reversed', player: { id: player.id, name: player.name } };
    });
    emit(tid, out);
    return out;
  }

  function reauctionUnsold(tid, user) {
    const n = tx(() => {
      const t = ownTournament(tid, user);
      if (!['live', 'paused'].includes(t.status)) throw new AuctionError('The auction is not running.', 409);
      const changed = q("UPDATE players SET status = 'pending' WHERE tournament_id = ? AND status = 'unsold'").run(tid).changes;
      audit(tid, user.id, 'unsold_requeued', { players: changed }, now());
      return changed;
    });
    emit(tid, { type: 'requeued', count: n });
    return n;
  }

  // After a restart: re-arm countdowns, and close lots whose time ran out while the server was down.
  function recover() {
    for (const { id } of q("SELECT id FROM tournaments WHERE status = 'live'").all()) {
      const a = auctionRow(id);
      if (a?.player_id && a.ends_at && a.ends_at <= now()) closeLot(id);
      else schedule(id);
    }
  }

  const stop = () => { for (const h of timers.values()) clearTimer(h); timers.clear(); };

  return {
    placeBid, start, pause, resume, end, next, sellNow, unsoldNow, withdraw, reverseSale, reauctionUnsold, tick, recover, stop,
    onChange: (fn) => listeners.push(fn),
    emit,
    timers, // exposed for tests: one entry per tournament with a running countdown
  };
}

function requireReason(reason) {
  const r = String(reason || '').trim();
  if (r.length < 3) throw new AuctionError('Give a reason (it is kept in the audit log).', 400);
  return r.slice(0, 300);
}

// Reason for Sell now / Mark unsold: required text, trimmed, 1–500 characters (rejected, not cut, when longer).
const MAX_MANUAL_REASON = 500;
function manualReason(reason) {
  if (reason !== undefined && reason !== null && typeof reason !== 'string') throw new AuctionError('The reason must be text.', 400);
  const r = (reason || '').trim();
  if (!r) throw new AuctionError('Give a reason for this manual decision (it is kept in the audit log).', 400);
  if (r.length > MAX_MANUAL_REASON) throw new AuctionError(`The reason can be at most ${MAX_MANUAL_REASON} characters.`, 400);
  return r;
}

module.exports = { createEngine, AuctionError, requireReason, manualReason, MAX_MANUAL_REASON };
