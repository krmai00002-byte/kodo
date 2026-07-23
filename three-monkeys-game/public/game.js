// ============================================================
// Three Monkeys — game.js
// Client-side game engine. Each of the 3 roles renders the SAME
// underlying world differently:
//   - blind: canvas hidden behind black overlay, relies on audio cues
//   - deaf:  full canvas, but zero audio, follows mute's gestures
//   - mute:  full canvas + instruction book, sends gestures, no chat
//
// Everything is automatic: pick a role, the room fills up on its
// own, the level starts itself, and clearing/failing a level moves
// everyone on to the next attempt without any manual navigation.
// ============================================================

const socket = io();

// ---------- Global state ----------
let myRole = null;
let myLevel = 1;
let inGame = false;
let gameConfig = null;
let gameState = null;
let timerInterval = null;
let timeLeft = 0;
let audioCtx = null;

// ---------- DOM refs ----------
const el = (id) => document.getElementById(id);
const landing = el('landing');
const lobby = el('lobby');
const gameScreen = el('gameScreen');
const blindOverlay = el('blindOverlay');
const winScreen = el('winScreen');
const loseScreen = el('loseScreen');
const gameCompleteScreen = el('gameCompleteScreen');

// ---------- Level config preview (mirrors server formula) ----------
function previewConfig(level) {
  const L = Math.min(Math.max(parseInt(level) || 1, 1), 30);
  const baseTime = 90, maxTime = 240;
  const time = Math.round(baseTime + (maxTime - baseTime) * ((L - 1) / 29));
  const hazardCount = 2 + Math.floor((L - 1) / 3);
  return { time, hazardCount };
}

// ---------- Role selection ----------
document.querySelectorAll('.role-card').forEach(card => {
  card.onclick = () => {
    const role = card.dataset.role;
    myRole = role;
    joinRoom(role);
  };
});

function showError(msg) {
  const t = el('landingError');
  t.textContent = msg;
  t.classList.remove('hidden');
  setTimeout(() => t.classList.add('hidden'), 3500);
}

function joinRoom(role) {
  socket.emit('join', { role });
  landing.classList.add('hidden');
  lobby.classList.remove('hidden');
  document.querySelectorAll('.lobby-slot').forEach(s => {
    s.classList.remove('filled', 'me');
    if (s.dataset.role === role) s.classList.add('me');
  });
}

el('leaveLobbyBtn').onclick = () => location.reload();
el('playAgainBtn').onclick = () => location.reload();

// ---------- Socket events ----------
socket.on('join_error', ({ message }) => {
  lobby.classList.add('hidden');
  landing.classList.remove('hidden');
  showError(message);
});

socket.on('room_update', (room) => {
  document.querySelectorAll('.lobby-slot').forEach(slotEl => {
    const role = slotEl.dataset.role;
    const filled = room.players[role] && room.players[role].connected;
    slotEl.classList.toggle('filled', !!filled);
  });
});

socket.on('player_left', ({ role }) => {
  if (inGame) {
    endGameToLobby(`القرد ${roleLabel(role)} خرج من اللعبة`);
  }
});

socket.on('game_start', ({ level, config, state }) => {
  myLevel = level;
  gameConfig = config;
  gameState = state;
  startLevel();
});

socket.on('player_action', (payload) => {
  if (!inGame || !gameState) return;
  if (payload.type === 'move' && payload.pos) {
    gameState.positions[payload.role] = payload.pos;
  }
});

socket.on('gesture', ({ g }) => {
  if (myRole === 'deaf') showGestureFlash(g);
});

// Level cleared — server will auto-advance shortly; just show status.
socket.on('level_complete', () => {
  inGame = false;
  stopTimer();
  winScreen.classList.remove('hidden');
});

// Level failed — server will auto-retry the same level shortly.
socket.on('level_failed', ({ reason }) => {
  inGame = false;
  stopTimer();
  el('loseReason').textContent = (reason || 'حاولوا تنسقوا أكتر المرة الجاية') + ' — بنعيد المحاولة حالاً...';
  loseScreen.classList.remove('hidden');
});

// All 30 levels cleared
socket.on('game_complete', () => {
  inGame = false;
  stopTimer();
  gameScreen.classList.add('hidden');
  winScreen.classList.add('hidden');
  loseScreen.classList.add('hidden');
  blindOverlay.classList.add('hidden');
  gameCompleteScreen.classList.remove('hidden');
});

function roleLabel(r) {
  return { blind: 'الأعمى', deaf: 'الأطرش', mute: 'الأخرس' }[r] || r;
}

function endGameToLobby(msg) {
  inGame = false;
  stopTimer();
  gameScreen.classList.add('hidden');
  winScreen.classList.add('hidden');
  loseScreen.classList.add('hidden');
  blindOverlay.classList.add('hidden');
  landing.classList.remove('hidden');
  showError(msg);
}

// ============================================================
// LEVEL DATA — Level 1 hand-designed. Levels are generated
// procedurally from a template afterwards (see buildLevel()).
// ============================================================
function buildLevel(levelNum) {
  const cfg = previewConfig(levelNum);
  // Grid: 8 cols x 6 rows. 0 = floor, 1 = wall, 3 = goal.
  const grid = [
    [1,1,1,1,1,1,1,1],
    [1,0,0,1,0,0,0,1],
    [1,0,0,1,0,1,0,1],
    [1,0,0,0,0,1,0,1],
    [1,0,1,1,0,0,0,1],
    [1,1,1,1,1,1,3,1],
  ];
  // Extra hazards scale with level difficulty, placed on floor tiles
  // deterministically (seeded by level) so all 3 clients compute the
  // identical layout without networking it.
  let seed = levelNum * 9301 + 49297;
  function rand() { seed = (seed * 233280 + 49297) % 233280; return seed / 233280; }
  const floorTiles = [];
  for (let y = 0; y < grid.length; y++)
    for (let x = 0; x < grid[0].length; x++)
      if (grid[y][x] === 0) floorTiles.push({ x, y });

  const hazards = [];
  for (let i = 0; i < cfg.hazardCount && floorTiles.length; i++) {
    const idx = Math.floor(rand() * floorTiles.length);
    const tile = floorTiles.splice(idx, 1)[0];
    if (tile.x <= 1) continue; // keep start area clear
    hazards.push(tile);
  }

  return { grid, hazards, goal: { x: 6, y: 5 }, cols: 8, rows: 6 };
}

// ============================================================
// GAME RUNTIME
// ============================================================
const canvas = el('gameCanvas');
const ctx = canvas.getContext('2d');
const TILE = 64;
let level = null;
let myPos = { x: 1, y: 1 };

function startLevel() {
  lobby.classList.add('hidden');
  gameScreen.classList.add('hidden');
  winScreen.classList.add('hidden');
  loseScreen.classList.add('hidden');
  gameCompleteScreen.classList.add('hidden');

  level = buildLevel(myLevel);

  // Starting positions spread along the left wall
  const starts = { blind: { x: 1, y: 1 }, deaf: { x: 1, y: 2 }, mute: { x: 1, y: 3 } };
  myPos = { ...starts[myRole] };
  gameState.positions = { ...starts };

  gameScreen.classList.remove('hidden');
  el('hudLevel').textContent = `مرحلة ${myLevel}`;
  el('hudRole').textContent = { blind: '🙈 أعمى', deaf: '🙉 أطرش', mute: '🙊 أخرس' }[myRole];

  // Role-specific UI
  blindOverlay.classList.toggle('hidden', myRole !== 'blind');
  el('instructionBook').classList.toggle('hidden', myRole !== 'mute');
  el('gestureBar').classList.toggle('hidden', myRole !== 'mute');
  if (myRole === 'mute') {
    el('instructionText').textContent = buildInstructionText(myLevel);
  }

  timeLeft = gameConfig.time;
  updateTimerUI();
  stopTimer();
  timerInterval = setInterval(() => {
    timeLeft--;
    updateTimerUI();
    if (timeLeft <= 0) {
      stopTimer();
      inGame = false;
      socket.emit('level_failed', { reason: 'خلص الوقت قبل ما توصلوا للهدف' });
    }
  }, 1000);

  inGame = true;
  initAudio();
  requestAnimationFrame(gameLoop);
}

function buildInstructionText(levelNum) {
  const cfg = previewConfig(levelNum);
  return `المرحلة فيها ${cfg.hazardCount} عقبات مخفية بين الحوائط. الطريق الآمن بيبدأ يمين، بعدين نزول عند أول فتحة، وبعدين يمين تاني للهدف (المربع الذهبي). وجّه زميلك الأطرش بالإشارات، وسيبه هو يوجّه زميلكم الأعمى بصوته.`;
}

function stopTimer() { if (timerInterval) clearInterval(timerInterval); timerInterval = null; }
function updateTimerUI() {
  const t = el('hudTimer');
  const m = Math.floor(Math.max(0, timeLeft) / 60);
  const s = Math.max(0, timeLeft) % 60;
  t.textContent = `${m}:${s.toString().padStart(2, '0')}`;
  t.classList.toggle('low', timeLeft <= 15);
}

// ---------- Movement ----------
function tryMove(dx, dy) {
  if (!inGame || !level) return;
  const nx = myPos.x + dx, ny = myPos.y + dy;
  if (ny < 0 || ny >= level.rows || nx < 0 || nx >= level.cols) return;
  if (level.grid[ny][nx] === 1) {
    playTone(140, 0.08); // wall bump sound
    return;
  }
  myPos = { x: nx, y: ny };
  gameState.positions[myRole] = myPos;
  socket.emit('player_action', { type: 'move', pos: myPos });

  // Hazard check
  const hit = level.hazards.find(h => h.x === nx && h.y === ny);
  if (hit) {
    playTone(90, 0.35);
    inGame = false;
    socket.emit('level_failed', { reason: `القرد ${roleLabel(myRole)} وقع في عقبة` });
    return;
  }

  // Goal check
  if (nx === level.goal.x && ny === level.goal.y) {
    playTone(600, 0.15);
    checkWin();
  } else {
    playTone(320, 0.05);
  }
}

function checkWin() {
  const p = gameState.positions;
  const atGoal = ['blind', 'deaf', 'mute'].every(r => {
    const pos = r === myRole ? myPos : p[r];
    return pos && pos.x === level.goal.x && pos.y === level.goal.y;
  });
  if (atGoal && inGame) {
    inGame = false;
    socket.emit('level_complete');
  }
}

// Keyboard controls
window.addEventListener('keydown', (e) => {
  if (!inGame) return;
  const map = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0],
                w: [0,-1], s:[0,1], a:[-1,0], d:[1,0] };
  if (map[e.key]) { tryMove(...map[e.key]); e.preventDefault(); }
});

// Touch controls
document.querySelectorAll('#touchControls button').forEach(btn => {
  btn.onclick = () => {
    const dir = btn.dataset.dir;
    const map = { up: [0,-1], down: [0,1], left: [-1,0], right: [1,0] };
    tryMove(...map[dir]);
  };
});

// Gesture bar (mute -> deaf)
document.querySelectorAll('#gestureBar button').forEach(btn => {
  btn.onclick = () => {
    if (!inGame) return;
    socket.emit('gesture', { g: btn.dataset.g });
  };
});

const GESTURE_ICON = { up: '👆', down: '👇', left: '👈', right: '👉', stop: '✋', danger: '⚠️', go: '✅' };
function showGestureFlash(g) {
  const div = document.createElement('div');
  div.className = 'gesture-flash';
  div.textContent = GESTURE_ICON[g] || '❓';
  document.body.appendChild(div);
  setTimeout(() => div.remove(), 1400);
}

// ---------- Audio cues ----------
function initAudio() {
  if (!audioCtx) {
    try { audioCtx = new (window.AudioContext || window.webkitAudioContext)(); } catch (e) {}
  }
}
function playTone(freq, dur) {
  if (myRole === 'deaf') return; // deaf: absolutely silent, always
  if (!audioCtx) return;
  const osc = audioCtx.createOscillator();
  const gain = audioCtx.createGain();
  osc.frequency.value = freq;
  osc.connect(gain);
  gain.connect(audioCtx.destination);
  gain.gain.setValueAtTime(0.15, audioCtx.currentTime);
  gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + dur);
  osc.start();
  osc.stop(audioCtx.currentTime + dur);
}

// ---------- Rendering ----------
function gameLoop() {
  if (!inGame) return;
  draw();
  requestAnimationFrame(gameLoop);
}

function draw() {
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#0a1610';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  if (myRole === 'blind') {
    ctx.save();
    const px = myPos.x * TILE + TILE/2, py = myPos.y * TILE + TILE/2;
    const grad = ctx.createRadialGradient(px, py, 0, px, py, 50);
    grad.addColorStop(0, 'rgba(242,208,107,0.15)');
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0,0,canvas.width,canvas.height);
    ctx.restore();
    return;
  }

  for (let y = 0; y < level.rows; y++) {
    for (let x = 0; x < level.cols; x++) {
      const tile = level.grid[y][x];
      const px = x * TILE, py = y * TILE;
      if (tile === 1) {
        ctx.fillStyle = '#1c3524';
        ctx.fillRect(px, py, TILE, TILE);
        ctx.strokeStyle = '#0f2016';
        ctx.strokeRect(px, py, TILE, TILE);
      } else {
        ctx.fillStyle = (x + y) % 2 === 0 ? '#12241a' : '#0f1e16';
        ctx.fillRect(px, py, TILE, TILE);
      }
    }
  }

  ctx.fillStyle = '#f2d06b';
  ctx.globalAlpha = 0.85;
  ctx.fillRect(level.goal.x * TILE + 8, level.goal.y * TILE + 8, TILE - 16, TILE - 16);
  ctx.globalAlpha = 1;
  ctx.font = '28px sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('🍌', level.goal.x * TILE + TILE/2, level.goal.y * TILE + TILE/2 + 10);

  level.hazards.forEach(h => {
    ctx.font = '26px sans-serif';
    ctx.fillText('🔥', h.x * TILE + TILE/2, h.y * TILE + TILE/2 + 9);
  });

  const icons = { blind: '🙈', deaf: '🙉', mute: '🙊' };
  ['blind', 'deaf', 'mute'].forEach(r => {
    const pos = r === myRole ? myPos : (gameState.positions[r] || { x: -1, y: -1 });
    if (pos.x < 0) return;
    ctx.font = '30px sans-serif';
    ctx.fillText(icons[r], pos.x * TILE + TILE/2, pos.y * TILE + TILE/2 + 10);
    if (r === myRole) {
      ctx.strokeStyle = '#f2d06b';
      ctx.lineWidth = 2;
      ctx.strokeRect(pos.x * TILE + 4, pos.y * TILE + 4, TILE - 8, TILE - 8);
    }
  });
}
