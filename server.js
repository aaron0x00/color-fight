/*
 * Color Fight - LAN multiplayer server.
 *
 * Zero dependencies. Serves the game folder and runs a small WebSocket relay:
 * the host's browser is authoritative for the match, this process only
 * forwards messages between the host and the players in the same room.
 *
 * Run:  node server.js [port]
 * Then open http://<your-lan-ip>:8124 on every device (same Wi-Fi).
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.argv[2]) || 8124;
const ROOT = __dirname;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.md': 'text/markdown; charset=utf-8'
};

/* ---------------- static file server ---------------- */
const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
  let rel = urlPath;
  if (urlPath === '/') rel = fs.existsSync(path.join(ROOT, 'index.html')) ? '/index.html' : '/paper-io.html';
  const file = path.normalize(path.join(ROOT, rel));
  if (!file.startsWith(ROOT)) { res.writeHead(403); res.end('forbidden'); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' });
    res.end(data);
  });
});

/* ---------------- LAN-only check ---------------- */
function isPrivateAddress(addr) {
  if (!addr) return false;
  let a = addr;
  if (a.startsWith('::ffff:')) a = a.slice(7);
  if (a === '::1' || a === 'localhost') return true;
  if (/^127\./.test(a)) return true;
  if (/^10\./.test(a)) return true;
  if (/^192\.168\./.test(a)) return true;
  const m = a.match(/^172\.(\d+)\./);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return true;
  if (/^fe80:/i.test(a) || /^f[cd][0-9a-f]{2}:/i.test(a)) return true;
  return false;
}

/* ---------------- rooms ---------------- */
const rooms = new Map();   // code -> { host, clients: [], started }
let nextConnId = 1;

function makeCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = '';
    for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];
  } while (rooms.has(code));
  return code;
}

function sendJSON(conn, obj) {
  if (conn && conn.ws && conn.ws.readyState === 1) conn.ws.send(JSON.stringify(obj));
}

function roomRoster(room) {
  return {
    host: room.host ? room.host.name : '',
    players: room.clients.map(c => ({ id: c.pid, name: c.name }))
  };
}

function broadcastRoster(room) {
  if (!room) return;
  const roster = roomRoster(room);
  sendJSON(room.host, { t: 'roster', ...roster });
  for (const c of room.clients) sendJSON(c, { t: 'roster', ...roster });
}

function leaveRoom(conn) {
  const room = conn.room;
  if (!room) return;
  if (conn.isHost) {
    for (const c of room.clients) sendJSON(c, { t: 'hostleft' });
    rooms.delete(room.code);
  } else {
    room.clients = room.clients.filter(c => c !== conn);
    sendJSON(room.host, { t: 'peerleft', id: conn.pid });
    broadcastRoster(room);
  }
  conn.room = null;
}

/* ---------------- minimal WebSocket server ---------------- */
const GUID = WS_GUID;

function wsAccept(key) {
  return crypto.createHash('sha1').update(key + GUID).digest('base64');
}

function encodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opcode;
  return Buffer.concat([header, payload]);
}

function sendText(ws, str) { ws.send(str); }

server.on('upgrade', (req, socket) => {
  const addr = socket.remoteAddress;
  if (!isPrivateAddress(addr)) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }
  const key = req.headers['sec-websocket-key'];
  if (!key || req.headers.upgrade?.toLowerCase() !== 'websocket') {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return;
  }
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${wsAccept(key)}\r\n\r\n`
  );

  const conn = { id: nextConnId++, ws: null, room: null, isHost: false, pid: 0, name: 'Player' };
  const ws = {
    readyState: 1,
    send(str) {
      if (this.readyState !== 1) return;
      socket.write(encodeFrame(1, Buffer.from(str)));
    },
    close() {
      if (this.readyState === 1) {
        this.readyState = 3;
        try { socket.write(encodeFrame(8, Buffer.alloc(0))); } catch {}
        socket.destroy();
      }
    }
  };
  conn.ws = ws;

  let buf = Buffer.alloc(0);
  let frags = [];
  let fragOpcode = 0;

  const handleMessage = (text) => {
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    if (!msg || typeof msg.t !== 'string') return;
    handleClientMessage(conn, msg);
  };

  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const b0 = buf[0], b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      if (len > 8 * 1024 * 1024) { ws.close(); return; }
      const maskLen = masked ? 4 : 0;
      if (buf.length < off + maskLen + len) return;
      const mask = masked ? buf.slice(off, off + 4) : null;
      const payload = Buffer.from(buf.slice(off + maskLen, off + maskLen + len));
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      buf = buf.slice(off + maskLen + len);

      if (opcode === 8) { ws.close(); return; }
      if (opcode === 9) { socket.write(encodeFrame(10, payload)); continue; }
      if (opcode === 10) continue;
      if (opcode === 0) {
        frags.push(payload);
        if (fin) { handleMessage(Buffer.concat(frags).toString('utf8')); frags = []; }
      } else if (opcode === 1) {
        if (fin) handleMessage(payload.toString('utf8'));
        else { frags = [payload]; }
      }
    }
  });

  socket.on('close', () => {
    ws.readyState = 3;
    leaveRoom(conn);
  });
  socket.on('error', () => { ws.readyState = 3; });
});

/* ---------------- relay protocol ---------------- */
function handleClientMessage(conn, msg) {
  switch (msg.t) {
    case 'host': {
      if (conn.room) leaveRoom(conn);
      const code = makeCode();
      const room = { code, host: conn, clients: [], started: false };
      rooms.set(code, room);
      conn.room = room;
      conn.isHost = true;
      conn.name = String(msg.name || 'Host').slice(0, 12);
      sendJSON(conn, { t: 'hosted', code });
      broadcastRoster(room);
      break;
    }
    case 'join': {
      const code = String(msg.code || '').toUpperCase();
      const room = rooms.get(code);
      if (!room) { sendJSON(conn, { t: 'err', msg: 'Room not found' }); return; }
      if (room.started) { sendJSON(conn, { t: 'err', msg: 'Match already started' }); return; }
      if (conn.room) leaveRoom(conn);
      conn.room = room;
      conn.isHost = false;
      conn.name = String(msg.name || 'Player').slice(0, 12);
      conn.pid = room.clients.length + 1;
      room.clients.push(conn);
      sendJSON(conn, { t: 'joined', code, id: conn.pid });
      broadcastRoster(room);
      break;
    }
    case 'start': {
      const room = conn.room;
      if (!room || !conn.isHost) return;
      room.started = true;
      for (const c of room.clients) sendJSON(c, { t: 'start', cfg: msg.cfg || {} });
      break;
    }
    case 'to': {
      // targeted message from host: { t:'to', peer: <pid>, msg: {...} }
      const room = conn.room;
      if (!room || !conn.isHost) return;
      const target = room.clients.find(c => c.pid === msg.peer);
      if (target) sendJSON(target, { t: 'relay', msg: msg.msg });
      break;
    }
    case 'in': {
      // player input -> host
      const room = conn.room;
      if (!room || conn.isHost) return;
      sendJSON(room.host, { t: 'in', id: conn.pid, a: Number(msg.a) });
      break;
    }
    case 's': {
      // host snapshot -> all clients
      const room = conn.room;
      if (!room || !conn.isHost) return;
      for (const c of room.clients) sendJSON(c, { ...msg, t: 's' });
      break;
    }
    case 'leave':
      leaveRoom(conn);
      break;
  }
}

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Color Fight server on http://0.0.0.0:${PORT}`);
  const nets = require('os').networkInterfaces();
  const ips = [];
  for (const list of Object.values(nets)) for (const n of list) if (n.family === 'IPv4' && !n.internal) ips.push(n.address);
  for (const ip of ips) console.log(`  LAN: http://${ip}:${PORT}`);
  console.log('  Only private/LAN addresses may connect.');
});
