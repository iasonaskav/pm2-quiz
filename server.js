/* PM² Quiz — multiplayer server
   Host screen:  /            (projector / shared screen)
   Team device:  /play        (join with the PIN)                     */
const http = require('http');
const fs = require('fs');
const path = require('path');
const wsmini = require('./wsmini');

const PORT = process.env.PORT || 3000;
const PUB = path.join(__dirname, 'public');
const QUESTIONS = JSON.parse(fs.readFileSync(path.join(PUB, 'questions.json'), 'utf8'));
const COLORS = ['#1C6A88','#D98E2B','#6A8F3A','#8E4C74','#405E84','#2E9E9A','#B8472F','#8A5A12'];
/* after the 8 base colours, generate distinct hues (golden-angle spacing) */
const colorFor = i => i < COLORS.length ? COLORS[i] : `hsl(${Math.round((i*137.508)%360)},55%,40%)`;
const MIME = {'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.json':'application/json; charset=utf-8','.jpg':'image/jpeg','.png':'image/png','.svg':'image/svg+xml'};

/* ---------- static files ---------- */
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/') p = '/host.html';
  if (p === '/play') p = '/play.html';
  const file = path.join(PUB, path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(PUB)) { res.writeHead(403).end('forbidden'); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, {'content-type':'text/plain; charset=utf-8'}).end('Δεν βρέθηκε'); return; }
    res.writeHead(200, {'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control':'no-cache'});
    res.end(data);
  });
});

/* ---------- rooms ---------- */
const rooms = new Map();                 // pin -> room
const newPin = () => { let p; do { p = String(1000 + Math.floor(Math.random()*9000)); } while (rooms.has(p)); return p; };
const send = (ws, msg) => { try { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); } catch(e){} };
const shuffle = a => { for (let i=a.length-1;i>0;i--){ const j=Math.random()*(i+1)|0; [a[i],a[j]]=[a[j],a[i]]; } return a; };

function publicTeams(room) {
  return room.teams.map(t => ({ id:t.id, name:t.name, color:t.color, pts:t.pts, corr:t.corr, ans:t.ans,
                                time:Math.round(t.time), online:!!(t.ws && t.ws.readyState===1),
                                answered: room.phase==='question' ? t.answer!=null : undefined }));
}
function broadcast(room, msg) {
  room.hosts.forEach(h => send(h, msg));
  room.teams.forEach(t => send(t.ws, msg));
}
function lobbyState(room) {
  return { type:'lobby', pin:room.pin, teams:publicTeams(room), started:room.started, config:room.config };
}
function pushState(room) { broadcast(room, lobbyState(room)); }

function buildDeck(room) {
  const chs = room.config.chapters;
  let pool = QUESTIONS.filter(q => chs.includes(q.ch));
  if (!pool.length) pool = QUESTIONS.slice();
  room.deck = shuffle(pool.slice());
  room.qIndex = 0;
}

function nextQuestion(room) {
  if (room.qIndex >= room.config.questions) return finish(room);
  if (!room.deck.length) buildDeck(room);
  room.q = room.deck.pop();
  room.qIndex++;
  room.phase = 'question';
  room.t0 = Date.now();
  room.teams.forEach(t => { t.answer = null; t.ms = null; });
  const payload = { type:'question', n:room.qIndex, total:room.config.questions,
                    q:room.q.q, options:room.q.o, chapter:room.q.ch, startedAt:room.t0 };
  room.hosts.forEach(h => send(h, payload));
  room.teams.forEach(t => send(t.ws, { ...payload, you:{ id:t.id, name:t.name, color:t.color } }));
  pushState(room);
}

function submit(room, team, choice) {
  if (room.phase !== 'question' || team.answer != null) return;
  team.answer = choice;
  team.ms = Date.now() - room.t0;
  send(team.ws, { type:'received', ms:team.ms });
  room.hosts.forEach(h => send(h, { type:'answered', teamId:team.id, ms:team.ms }));
  if (room.teams.every(t => t.answer != null)) setTimeout(() => reveal(room), 350);
}

function reveal(room) {
  if (room.phase !== 'question') return;
  room.phase = 'reveal';
  const n = Math.max(2, room.teams.length);
  const answered = room.teams.filter(t => t.answer != null);
  const correct = answered.filter(t => t.answer === room.q.a);
  const mode = room.config.speedMode;
  const forSpeed = mode === 'off' ? [] : (mode === 'correct' ? correct : answered);
  const ranked = forSpeed.slice().sort((a,b) => a.ms - b.ms);
  const gain = {};
  room.teams.forEach(t => { gain[t.id] = { correct:false, base:0, speed:0, ms:t.ms, choice:t.answer }; });
  correct.forEach(t => { t.corr++; t.pts += n-1; gain[t.id].correct = true; gain[t.id].base = n-1; });
  ranked.forEach((t, i) => { const p = Math.max(0, n-1-i); t.pts += p; gain[t.id].speed = p; });
  room.teams.forEach(t => { if (t.answer != null) { t.ans++; t.time += t.ms; } });
  broadcast(room, { type:'reveal', correct:room.q.a, correctText:room.q.o[room.q.a],
                    gains:gain, speed:mode !== 'off', teams:publicTeams(room), last:room.qIndex >= room.config.questions });
}

function finish(room) {
  room.phase = 'over';
  const rank = publicTeams(room).sort((a,b) => b.pts - a.pts || a.time - b.time);
  broadcast(room, { type:'over', ranking:rank });
}

/* ---------- websocket ---------- */
const wss = wsmini.attach(server);
wss.on('connection', ws => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch(e) { return; }

    if (m.type === 'host') {                       // open a new room
      const pin = newPin();
      const room = { pin, hosts:[ws], teams:[], started:false, phase:'lobby', deck:[], qIndex:0, q:null, t0:0,
                     config:{ questions:12, chapters:[...new Set(QUESTIONS.map(q=>q.ch))].sort(), speedMode:'all' },
                     created:Date.now() };
      rooms.set(pin, room);
      ws.room = room; ws.role = 'host';
      send(ws, { type:'hosted', pin, chapters:countByChapter() });
      pushState(room);
      return;
    }
    if (m.type === 'rehost') {                     // host reconnects; unknown pin -> fresh room
      if (!rooms.has(String(m.pin))) { ws.send(JSON.stringify({ type:'stale' })); return; }
      const room = rooms.get(String(m.pin));
      room.hosts.push(ws); ws.room = room; ws.role = 'host';
      send(ws, { type:'hosted', pin:room.pin, chapters:countByChapter() });
      pushState(room);
      return;
    }
    if (m.type === 'join') {
      const room = rooms.get(String(m.pin || '').trim());
      if (!room) return send(ws, { type:'error', message:'Λάθος PIN — δεν βρέθηκε παιχνίδι.' });
      const name = String(m.name || '').trim().slice(0, 20) || ('Ομάδα ' + (room.teams.length + 1));
      const back = room.teams.find(t => t.name.toLowerCase() === name.toLowerCase());
      if (back) { back.ws = ws; ws.room = room; ws.role = 'team'; ws.team = back;
                  send(ws, { type:'joined', pin:room.pin, you:{ id:back.id, name:back.name, color:back.color } });
                  pushState(room); return; }
      if (room.started) return send(ws, { type:'error', message:'Το παιχνίδι έχει ήδη ξεκινήσει.' });
      const team = { id:'t'+(room.teams.length+1), name, color:colorFor(room.teams.length), ws,
                     pts:0, corr:0, ans:0, time:0, answer:null, ms:null };
      room.teams.push(team); ws.room = room; ws.role = 'team'; ws.team = team;
      send(ws, { type:'joined', pin:room.pin, you:{ id:team.id, name:team.name, color:team.color } });
      pushState(room);
      return;
    }

    const room = ws.room;
    if (!room) return;
    if (ws.role === 'host') {
      if (m.type === 'config' && !room.started) {
        if (Number.isFinite(m.questions)) room.config.questions = Math.min(50, Math.max(1, m.questions|0));
        if (Array.isArray(m.chapters) && m.chapters.length) room.config.chapters = m.chapters;
        if (['off','all','correct'].includes(m.speedMode)) room.config.speedMode = m.speedMode;
        pushState(room);
      }
      if (m.type === 'start' && !room.started && room.teams.length >= 1) {
        room.started = true; buildDeck(room); broadcast(room, { type:'started' }); nextQuestion(room);
      }
      if (m.type === 'reveal') reveal(room);
      if (m.type === 'next' && room.phase === 'reveal') nextQuestion(room);
      if (m.type === 'finish') finish(room);
    }
    if (ws.role === 'team' && m.type === 'answer') submit(room, ws.team, m.choice|0);
  });

  ws.on('close', () => {
    const room = ws.room; if (!room) return;
    if (ws.role === 'host') room.hosts = room.hosts.filter(h => h !== ws);
    pushState(room);
  });
});

function countByChapter() {
  const c = {}; QUESTIONS.forEach(q => c[q.ch] = (c[q.ch]||0)+1); return c;
}

/* keep connections alive + clean up stale rooms */
setInterval(() => {
  wss.clients.forEach(ws => { if (ws.isAlive === false) return ws.terminate(); ws.isAlive = false; try { ws.ping(); } catch(e){} });
  const cutoff = Date.now() - 6*3600*1000;
  rooms.forEach((r, pin) => { if (r.created < cutoff && !r.hosts.length) rooms.delete(pin); });
}, 30000);

server.listen(PORT, () => console.log('PM² quiz server → http://localhost:' + PORT));
