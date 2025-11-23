const express = require('express');
const session = require('express-session');
const bodyParser = require('body-parser');
const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode');
const axios = require('axios');
const path = require('path');
const Database = require('better-sqlite3');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;

// Initialize SQLite database
const dbPath = process.env.DB_PATH || 'whatsapp.db';
const db = new Database(dbPath);

// Create tables if they don't exist
db.exec(`
  CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY,
    phone TEXT,
    status TEXT DEFAULT 'disconnected',
    created_at INTEGER DEFAULT (strftime('%s', 'now')),
    updated_at INTEGER DEFAULT (strftime('%s', 'now'))
  );

  CREATE TABLE IF NOT EXISTS device_settings (
    device_id TEXT PRIMARY KEY,
    auto_reply INTEGER DEFAULT 0,
    reply_personal INTEGER DEFAULT 1,
    reply_group INTEGER DEFAULT 0,
    typing INTEGER DEFAULT 0,
    webhook TEXT,
    reply_message TEXT DEFAULT 'Thank you for your message!',
    FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id TEXT NOT NULL,
    from_number TEXT NOT NULL,
    message_body TEXT,
    is_group INTEGER DEFAULT 0,
    timestamp INTEGER NOT NULL,
    created_at INTEGER DEFAULT (strftime('%s', 'now')),
    FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS message_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id TEXT NOT NULL,
    from_number TEXT NOT NULL,
    to_number TEXT NOT NULL,
    message TEXT,
    direction TEXT,
    status TEXT DEFAULT 'sent',
    created_at INTEGER DEFAULT (strftime('%s', 'now')),
    FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_messages_device ON messages(device_id);
  CREATE INDEX IF NOT EXISTS idx_messages_timestamp ON messages(timestamp);
  CREATE INDEX IF NOT EXISTS idx_logs_device ON message_logs(device_id);
  CREATE INDEX IF NOT EXISTS idx_logs_created ON message_logs(created_at);
`);

// Store active WhatsApp clients
const clients = new Map();

// Middleware
app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));
app.use(express.static('public'));
app.use(session({
  secret: 'whatsapp-manager-secret-key',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 24 * 60 * 60 * 1000 }
}));

// Auth middleware (only for dashboard)
const requireAuth = (req, res, next) => {
  if (req.session.loggedIn) {
    next();
  } else {
    res.status(401).json({ error: 'Unauthorized' });
  }
};

// Database helper functions
const deviceDb = {
  create: (id) => {
    const stmt = db.prepare('INSERT INTO devices (id, status) VALUES (?, ?)');
    stmt.run(id, 'disconnected');
    
    const settingsStmt = db.prepare(`
      INSERT INTO device_settings (device_id, reply_message) 
      VALUES (?, 'Thank you for your message!')
    `);
    settingsStmt.run(id);
    return id;
  },
  
  update: (id, data) => {
    const stmt = db.prepare('UPDATE devices SET phone = ?, status = ?, updated_at = ? WHERE id = ?');
    stmt.run(data.phone, data.status, Math.floor(Date.now() / 1000), id);
  },
  
  delete: (id) => {
    const stmt = db.prepare('DELETE FROM devices WHERE id = ?');
    stmt.run(id);
  },
  
  getAll: () => {
    const stmt = db.prepare(`
      SELECT d.*, 
             s.auto_reply, s.reply_personal, s.reply_group, 
             s.typing, s.webhook, s.reply_message
      FROM devices d
      LEFT JOIN device_settings s ON d.id = s.device_id
      ORDER BY d.created_at DESC
    `);
    return stmt.all();
  },
  
  getSettings: (deviceId) => {
    const stmt = db.prepare('SELECT * FROM device_settings WHERE device_id = ?');
    return stmt.get(deviceId);
  },
  
  updateSettings: (deviceId, settings) => {
    const stmt = db.prepare(`
      UPDATE device_settings 
      SET auto_reply = ?, reply_personal = ?, reply_group = ?, 
          typing = ?, webhook = ?, reply_message = ?
      WHERE device_id = ?
    `);
    stmt.run(
      settings.autoReply ? 1 : 0,
      settings.replyPersonal ? 1 : 0,
      settings.replyGroup ? 1 : 0,
      settings.typing ? 1 : 0,
      settings.webhook || '',
      settings.replyMessage,
      deviceId
    );
  }
};

const messageDb = {
  save: (deviceId, from, body, isGroup, timestamp) => {
    const stmt = db.prepare(`
      INSERT INTO messages (device_id, from_number, message_body, is_group, timestamp)
      VALUES (?, ?, ?, ?, ?)
    `);
    return stmt.run(deviceId, from, body, isGroup ? 1 : 0, timestamp);
  },
  
  log: (deviceId, from, to, message, direction) => {
    const stmt = db.prepare(`
      INSERT INTO message_logs (device_id, from_number, to_number, message, direction)
      VALUES (?, ?, ?, ?, ?)
    `);
    return stmt.run(deviceId, from, to, message, direction);
  },
  
  getRecent: (deviceId, limit = 50) => {
    const stmt = db.prepare(`
      SELECT * FROM messages 
      WHERE device_id = ?
      ORDER BY timestamp DESC 
      LIMIT ?
    `);
    return stmt.all(deviceId, limit);
  },
  
  getStats: (deviceId) => {
    const stmt = db.prepare(`
      SELECT 
        COUNT(*) as total,
        SUM(CASE WHEN is_group = 0 THEN 1 ELSE 0 END) as personal,
        SUM(CASE WHEN is_group = 1 THEN 1 ELSE 0 END) as groups,
        COUNT(DISTINCT from_number) as unique_senders
      FROM messages
      WHERE device_id = ?
    `);
    return stmt.get(deviceId);
  }
};

// Load existing devices from database on startup
const loadExistingDevices = () => {
  const devices = deviceDb.getAll();
  
  devices.forEach(device => {
    if (device.status === 'connected') {
      initializeClient(device.id, true);
    }
  });
};

// Initialize WhatsApp client
const initializeClient = async (deviceId, isReconnect = false) => {
  const client = new Client({
    authStrategy: new LocalAuth({ clientId: deviceId }),
    puppeteer: {
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox']
    }
  });

  client.on('qr', async (qr) => {
    const qrImage = await qrcode.toDataURL(qr);
    client.qrCode = qrImage;
  });

  client.on('ready', () => {
    console.log(`Device ${deviceId} is ready!`);
    const phone = client.info?.wid?.user || 'N/A';
    deviceDb.update(deviceId, { phone, status: 'connected' });
  });

  client.on('message', async (message) => {
    await handleMessage(client, deviceId, message);
  });

  client.on('disconnected', (reason) => {
    console.log(`Device ${deviceId} disconnected:`, reason);
    deviceDb.update(deviceId, { phone: client.info?.wid?.user || '', status: 'disconnected' });
  });

  clients.set(deviceId, client);
  await client.initialize();
};

// Handle incoming messages
async function handleMessage(client, deviceId, message) {
  const settings = deviceDb.getSettings(deviceId);
  
  if (!settings) return;
  
  const isGroup = message.from.includes('@g.us');
  
  messageDb.save(deviceId, message.from, message.body, isGroup, message.timestamp);
  
  if ((isGroup && !settings.reply_group) || (!isGroup && !settings.reply_personal)) {
    return;
  }
  
  if (settings.typing) {
    const chat = await message.getChat();
    await chat.sendStateTyping();
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  
  if (settings.webhook) {
    try {
      await axios.post(settings.webhook, {
        deviceId,
        from: message.from,
        body: message.body,
        timestamp: message.timestamp,
        isGroup
      });
    } catch (error) {
      console.error('Webhook error:', error.message);
    }
  }
  // Only send auto-reply if enabled
  if (settings.auto_reply) {
    if (settings.typing) {
      const chat = await message.getChat();
      await chat.sendStateTyping();
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
    
    await message.reply(settings.reply_message);
    messageDb.log(deviceId, client.info?.wid?.user || '', message.from, settings.reply_message, 'outgoing');
  }
  
  // await message.reply(settings.reply_message);
  // messageDb.log(deviceId, client.info?.wid?.user || '', message.from, settings.reply_message, 'outgoing');
}

// API Routes

app.post('/api/login', (req, res) => {
  const { username, password } = req.body;
  
  if (username === 'anurkholis' && password === 'Coba-1234') {
    req.session.loggedIn = true;
    req.session.username = username;
    res.json({ success: true });
  } else {
    res.status(401).json({ error: 'Invalid credentials' });
  }
});

app.post('/api/logout', (req, res) => {
  req.session.destroy();
  res.json({ success: true });
});

app.get('/api/check-auth', (req, res) => {
  res.json({ loggedIn: !!req.session.loggedIn });
});

app.get('/api/devices', requireAuth, (req, res) => {
  const devices = deviceDb.getAll();
  
  const devicesWithStatus = devices.map(device => {
    const client = clients.get(device.id);
    return {
      id: device.id,
      status: device.status,
      phone: device.phone || 'N/A',
      autoReply: device.auto_reply === 1,
      replyPersonal: device.reply_personal === 1,
      replyGroup: device.reply_group === 1,
      typing: device.typing === 1,
      webhook: device.webhook || '',
      replyMessage: device.reply_message || 'Thank you for your message!',
      hasQR: client?.qrCode ? true : false
    };
  });
  
  res.json(devicesWithStatus);
});

app.post('/api/devices', requireAuth, async (req, res) => {
  const deviceId = 'device_' + Date.now();
  
  try {
    deviceDb.create(deviceId);
    await initializeClient(deviceId);

    res.json({ 
      success: true, 
      deviceId,
      message: 'Device added. Scan QR code to connect.'
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/devices/:deviceId/qr', requireAuth, (req, res) => {
  const { deviceId } = req.params;
  const client = clients.get(deviceId);
  
  if (!client) {
    return res.status(404).json({ error: 'Device not found' });
  }
  
  if (client.qrCode) {
    res.json({ qrCode: client.qrCode });
  } else if (client.info) {
    res.json({ connected: true, phone: client.info.wid.user });
  } else {
    res.json({ waiting: true });
  }
});

app.put('/api/devices/:deviceId/config', requireAuth, (req, res) => {
  const { deviceId } = req.params;
  const config = req.body;
  
  if (!clients.has(deviceId)) {
    return res.status(404).json({ error: 'Device not found' });
  }
  
  deviceDb.updateSettings(deviceId, config);
  res.json({ success: true, config });
});

app.delete('/api/devices/:deviceId', requireAuth, async (req, res) => {
  const { deviceId } = req.params;
  const client = clients.get(deviceId);
  
  if (!client) {
    return res.status(404).json({ error: 'Device not found' });
  }
  
  try {
    await client.destroy();
    clients.delete(deviceId);
    deviceDb.delete(deviceId);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/send-message', async (req, res) => {
  const { deviceId, to, message } = req.body;
  
  if (!deviceId || !to || !message) {
    return res.status(400).json({ 
      error: 'Missing required fields: deviceId, to, message' 
    });
  }
  
  const client = clients.get(deviceId);
  
  if (!client) {
    return res.status(404).json({ error: 'Device not found' });
  }
  
  if (!client.info) {
    return res.status(400).json({ error: 'Device not connected. Please scan QR code first.' });
  }
  
  try {
    let targetNumber = to;
    
    if (!targetNumber.includes('@')) {
      targetNumber = `${targetNumber}@c.us`;
    }
    
    console.log(`Sending message from ${deviceId} to ${targetNumber}`);
    
    const sentMessage = await client.sendMessage(targetNumber, message);
    
    messageDb.log(
      deviceId, 
      client.info?.wid?.user || '', 
      targetNumber, 
      message, 
      'outgoing'
    );
    
    res.json({ 
      success: true, 
      message: 'Message sent successfully',
      messageId: sentMessage.id?.id || null
    });
    
  } catch (error) {
    console.error('Send message error:', error);
    
    res.status(500).json({ 
      error: 'Failed to send message',
      details: error.message,
      hint: 'Make sure the device is connected and the recipient number is valid'
    });
  }
});

app.get('/api/devices/:deviceId/stats', requireAuth, (req, res) => {
  const { deviceId } = req.params;
  const stats = messageDb.getStats(deviceId);
  res.json(stats || {});
});

app.get('/api/devices/:deviceId/messages', requireAuth, (req, res) => {
  const { deviceId } = req.params;
  const limit = parseInt(req.query.limit) || 50;
  const messages = messageDb.getRecent(deviceId, limit);
  res.json(messages);
});

app.get('/api/devices/:deviceId/status', (req, res) => {
  const { deviceId } = req.params;
  const client = clients.get(deviceId);
  
  if (!client) {
    return res.status(404).json({ 
      error: 'Device not found',
      deviceId 
    });
  }
  
  const info = client.info;
  
  res.json({
    deviceId,
    exists: true,
    connected: !!info,
    phone: info?.wid?.user || null,
    platform: info?.platform || null,
    battery: info?.battery || null,
    hasQR: !!client.qrCode
  });
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
  console.log('Loading existing devices...');
  loadExistingDevices();
});

process.on('SIGINT', () => {
  console.log('Shutting down gracefully...');
  
  clients.forEach((client, deviceId) => {
    const phone = client.info?.wid?.user || '';
    const status = client.info ? 'connected' : 'disconnected';
    deviceDb.update(deviceId, { phone, status });
  });
  
  db.close();
  process.exit(0);
});