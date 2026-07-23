// ============================================================
// Three Monkeys — server.js
// Co-op online game: Blind / Deaf / Mute monkeys, 30 levels.
// Single shared room (all 3 players are physically together) —
// joining just needs a role. Level start/advance/retry are fully
// automatic: server drives progression, clients just render it.
// ============================================================

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

// ---- Level config: difficulty scales, timer scales with it ----
const MAX_LEVEL = 30;
function levelConfig(level) {
  const L = Math.min(Math.max(parseInt(level) || 1, 1), MAX_LEVEL);
  // Base time 90s, grows toward 240s at level 30, but harder levels also
  // add hazards/obstacles so more time is fair, not just "easier".
  const baseTime = 90;
  const maxTime = 240;
  const time = Math.round(baseTime + (maxTime - baseTime) * ((L - 1) / (MAX_LEVEL - 1)));
  const hazardCount = 2 + Math.floor((L - 1) / 3); // grows every 3 levels
  const speedMultiplier = 1 + (L - 1) * 0.03;
  return { level: L, time, hazardCount, speedMultiplier };
}

// ---- Room state ----
// Single shared room — the 3 players sitting together always land
// together automatically. No manual level codes.
// room.currentLevel advances automatically as they clear levels.
const ROOM_ID = 'main';
const room = {
  players: { blind: null, deaf: null, mute: null },
  started: false,
  currentLevel: 1,
  config: levelConfig(1),
  state: null,
};

function roomSummary() {
  return {
    players: Object.fromEntries(
      Object.entries(room.players).map(([role, p]) => [role, p ? { connected: true } : null])
    ),
    started: room.started,
    currentLevel: room.currentLevel,
    config: room.config,
  };
}

function beginLevel(levelNum) {
  room.currentLevel = Math.min(Math.max(levelNum, 1), MAX_LEVEL);
  room.config = levelConfig(room.currentLevel);
  room.started = true;
  room.state = {
    startedAt: Date.now(),
    positions: {
      blind: { x: 1, y: 1 },
      deaf: { x: 1, y: 3 },
      mute: { x: 1, y: 5 },
    },
    signals: [],
  };
  io.to(ROOM_ID).emit('game_start', {
    level: room.currentLevel,
    config: room.config,
    state: room.state,
  });
}

io.on('connection', (socket) => {
  let joinedRole = null;

  socket.on('join', ({ role }) => {
    if (!['blind', 'deaf', 'mute'].includes(role)) return;

    if (room.players[role] && room.players[role].id !== socket.id) {
      socket.emit('join_error', { message: 'الدور ده متاخد بالفعل — اختار دور تاني' });
      return;
    }

    room.players[role] = { id: socket.id };
    joinedRole = role;
    socket.join(ROOM_ID);
    socket.data.role = role;

    io.to(ROOM_ID).emit('room_update', roomSummary());

    // Auto-start automatically as soon as all 3 roles are present
    const allPresent = room.players.blind && room.players.deaf && room.players.mute;
    if (allPresent && !room.started) {
      beginLevel(room.currentLevel);
    }
  });

  // Movement / actions relay — server just re-broadcasts so all 3
  // clients render a consistent world state.
  socket.on('player_action', (payload) => {
    if (!joinedRole) return;
    socket.to(ROOM_ID).emit('player_action', {
      role: joinedRole,
      ...payload,
    });
  });

  // Mute player "gesture" signal to guide the deaf player
  socket.on('gesture', (payload) => {
    if (joinedRole !== 'mute') return;
    socket.to(ROOM_ID).emit('gesture', payload);
  });

  // A client detects all 3 are on the goal tile -> level cleared.
  // Server owns advancement so it can't desync between clients.
  socket.on('level_complete', () => {
    if (!joinedRole || !room.started) return;
    room.started = false;
    io.to(ROOM_ID).emit('level_complete', { level: room.currentLevel });
    const next = room.currentLevel + 1;
    if (next > MAX_LEVEL) {
      io.to(ROOM_ID).emit('game_complete');
      return;
    }
    // Short pause so players see the "cleared!" celebration, then
    // auto-advance to the next level for everyone at once.
    setTimeout(() => {
      if (room.players.blind && room.players.deaf && room.players.mute) {
        beginLevel(next);
      }
    }, 2200);
  });

  socket.on('level_failed', (payload) => {
    if (!joinedRole || !room.started) return;
    room.started = false;
    io.to(ROOM_ID).emit('level_failed', payload || {});
    // Auto-retry the same level after a short pause
    setTimeout(() => {
      if (room.players.blind && room.players.deaf && room.players.mute) {
        beginLevel(room.currentLevel);
      }
    }, 2800);
  });

  socket.on('disconnect', () => {
    if (!joinedRole) return;
    if (room.players[joinedRole] && room.players[joinedRole].id === socket.id) {
      room.players[joinedRole] = null;
      room.started = false;
      room.state = null;
      io.to(ROOM_ID).emit('room_update', roomSummary());
      io.to(ROOM_ID).emit('player_left', { role: joinedRole });
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Three Monkeys server running on port ${PORT}`);
});
