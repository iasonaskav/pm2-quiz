/* Minimal RFC 6455 WebSocket server — no dependencies.
   Enough for this app: text frames, ping/pong, close, fragmentation. */
const crypto = require('crypto');
const { EventEmitter } = require('events');
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

class Conn extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket; this.readyState = 1; this.buf = Buffer.alloc(0); this.frags = []; this.fragOp = 0;
    socket.on('data', d => { this.buf = Buffer.concat([this.buf, d]); try { this.parse(); } catch (e) { this.terminate(); } });
    socket.on('close', () => this.close());
    socket.on('error', () => this.close());
    socket.setTimeout(0); socket.setNoDelay(true);
  }
  parse() {
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0, op = b[0] & 0x0f, masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f, off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (b.length < 10) return; const big = b.readBigUInt64BE(2); if (big > 8n*1024n*1024n) return this.terminate(); len = Number(big); off = 10; }
      let mask = null;
      if (masked) { if (b.length < off + 4) return; mask = b.slice(off, off + 4); off += 4; }
      if (b.length < off + len) return;
      let payload = b.slice(off, off + len);
      if (mask) { const out = Buffer.allocUnsafe(len); for (let i = 0; i < len; i++) out[i] = payload[i] ^ mask[i & 3]; payload = out; }
      this.buf = b.slice(off + len);
      if (op === 0x8) { this.sendFrame(0x8, Buffer.alloc(0)); this.close(); return; }
      if (op === 0x9) { this.sendFrame(0xA, payload); continue; }
      if (op === 0xA) { this.emit('pong'); continue; }
      if (op === 0x0) { this.frags.push(payload); if (fin) { const full = Buffer.concat(this.frags); this.frags = []; if (this.fragOp === 0x1) this.emit('message', full.toString('utf8')); } continue; }
      if (op === 0x1 || op === 0x2) {
        if (!fin) { this.fragOp = op; this.frags = [payload]; continue; }
        if (op === 0x1) this.emit('message', payload.toString('utf8'));
        continue;
      }
    }
  }
  sendFrame(op, payload) {
    if (this.readyState !== 1) return;
    const len = payload.length;
    let head;
    if (len < 126) { head = Buffer.alloc(2); head[1] = len; }
    else if (len < 65536) { head = Buffer.alloc(4); head[1] = 126; head.writeUInt16BE(len, 2); }
    else { head = Buffer.alloc(10); head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
    head[0] = 0x80 | op;
    try { this.socket.write(Buffer.concat([head, payload])); } catch (e) { this.close(); }
  }
  send(str) { this.sendFrame(0x1, Buffer.from(String(str), 'utf8')); }
  ping() { this.sendFrame(0x9, Buffer.alloc(0)); }
  close() { if (this.readyState === 3) return; this.readyState = 3; try { this.socket.destroy(); } catch (e) {} this.emit('close'); }
  terminate() { this.close(); }
}

function attach(server) {
  const hub = new EventEmitter();
  hub.clients = new Set();
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) { socket.destroy(); return; }
    const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    const conn = new Conn(socket);
    hub.clients.add(conn);
    conn.on('close', () => hub.clients.delete(conn));
    hub.emit('connection', conn);
  });
  return hub;
}
module.exports = { attach };
