const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const os = require('os');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST']
  }
});

const PORT = process.env.PORT || 3000;
const API_SECRET_TOKEN = process.env.API_SECRET_TOKEN || 'MI_SECRET_TOKEN_YAPE_PLIN_2026';
const ADMIN_PIN = process.env.ADMIN_PIN || '2021';
const DB_FILE = path.join(__dirname, 'database.json');
let publicTunnelUrl = null;

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Obtener las IPs locales de la PC donde se instale el sistema
function getLocalIPs() {
  const interfaces = os.networkInterfaces();
  const ips = [];
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal && !iface.address.startsWith('169.254')) {
        ips.push({ interface: name, ip: iface.address });
      }
    }
  }
  return ips;
}

// Cargar o inicializar base de datos persistente en disco
function loadDatabase() {
  try {
    if (fs.existsSync(DB_FILE)) {
      const raw = fs.readFileSync(DB_FILE, 'utf-8');
      const parsed = JSON.parse(raw);
      if (typeof parsed.cajeraActive === 'undefined') {
        parsed.cajeraActive = true;
      }
      return parsed;
    }
  } catch (err) {
    console.error('Error leyendo database.json:', err);
  }
  return {
    cajeraActive: true,
    sales: [
      {
        id: 'VENTA-1001',
        customerName: 'Carlos Mendoza',
        amount: 15.50,
        status: 'PENDIENTE',
        walletUsed: null,
        operationCode: null,
        createdAt: new Date(Date.now() - 5 * 60 * 1000).toISOString()
      },
      {
        id: 'VENTA-1002',
        customerName: 'Maria Torres',
        amount: 25.00,
        status: 'PENDIENTE',
        walletUsed: null,
        operationCode: null,
        createdAt: new Date().toISOString()
      }
    ],
    payments: []
  };
}

function saveDatabase() {
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(database, null, 2), 'utf-8');
  } catch (err) {
    console.error('Error guardando database.json:', err);
  }
}

const database = loadDatabase();
saveDatabase();

// Middleware de autenticación para el Webhook del APK Android
function verifyWebhookToken(req, res, next) {
  const token = req.headers['x-api-key'] || req.headers['authorization'];
  if (!token || token.replace('Bearer ', '') !== API_SECRET_TOKEN) {
    return res.status(401).json({
      success: false,
      message: 'No autorizado: Token de Webhook inválido o ausente'
    });
  }
  next();
}

// REST API Endpoints

// 1. Webhook para recibir notificaciones desde el aplicativo Android
app.post('/api/webhook/payment', verifyWebhookToken, (req, res) => {
  try {
    const { wallet, amount, currency, senderName, referenceCode, rawNotification, timestamp, deviceModel } = req.body;

    if (!amount || isNaN(parseFloat(amount))) {
      return res.status(400).json({ success: false, message: 'Monto inválido' });
    }

    const numericAmount = parseFloat(amount);

    // Si el celular envió "Desconocido" (ej. por asterisco en "Confirmación de Pago Roberto Bla* te envió un pago por S/ 1"),
    // extraer el nombre real directamente desde rawNotification en el servidor
    let cleanSenderName = senderName || 'No especificado';
    if ((cleanSenderName === 'Desconocido' || cleanSenderName === 'No especificado') && rawNotification) {
      const m = rawNotification.match(/(?:Confirmaci[oó]n de Pago|Te yapearon!?|Plin de)\s+([A-ZÁÉÍÓÚÑa-záéíóúñ\s\.\*]{2,45}?)\s+(?:te\s+envi[oó]|te\s+yape[oó]|por\s+S\/)/i);
      if (m && m[1]) {
        cleanSenderName = m[1].trim();
      }
    }

    // Control Anti-Duplicados: evitar registrar el mismo pago dos veces si viene de un reintento offline
    const existingPayment = database.payments.find(p =>
      p.wallet === (wallet || 'DESCONOCIDO') &&
      Math.abs(p.amount - numericAmount) < 0.01 &&
      p.senderName === (senderName || 'No especificado') &&
      (
        (referenceCode && referenceCode !== 'NO_CODE' && referenceCode !== 'SIN_CODIGO' && p.referenceCode === referenceCode) ||
        (timestamp && p.receivedAt === timestamp)
      )
    );

    if (existingPayment) {
      console.log(`[PAGO DUPLICADO IGNORADO] Ya estaba registrado el pago ${existingPayment.id}`);
      return res.status(200).json({
        success: true,
        duplicate: true,
        message: 'Pago ya había sido registrado previamente',
        matchedSaleId: existingPayment.matchedSaleId,
        paymentId: existingPayment.id
      });
    }

    const paymentRecord = {
      id: `PAY-${Date.now()}`,
      wallet: wallet || 'DESCONOCIDO',
      amount: numericAmount,
      currency: currency || 'PEN',
      senderName: cleanSenderName,
      referenceCode: referenceCode || 'SIN_CODIGO',
      rawNotification: rawNotification || '',
      receivedAt: timestamp || new Date().toISOString(),
      deviceModel: deviceModel || 'Android',
      matchedSaleId: null
    };

    // Intentar vincular automáticamente con una venta pendiente por el monto exacto
    const pendingSale = database.sales.find(
      sale => sale.status === 'PENDIENTE' && Math.abs(sale.amount - numericAmount) < 0.01
    );

    if (pendingSale) {
      pendingSale.status = 'PAGADO';
      pendingSale.walletUsed = paymentRecord.wallet;
      pendingSale.operationCode = paymentRecord.referenceCode;
      pendingSale.paidAt = new Date().toISOString();
      paymentRecord.matchedSaleId = pendingSale.id;
      console.log(`[VINCULACIÓN EXITOSA] Venta ${pendingSale.id} vinculada con pago ${paymentRecord.referenceCode}`);
    } else {
      console.log(`[PAGO RECIBIDO SIN VINCULAR] S/ ${numericAmount} de ${senderName}`);
    }

    database.payments.unshift(paymentRecord);
    saveDatabase();

    // Emitir notificación en tiempo real a todos los clientes web (Socket.io)
    io.emit('payment_received', {
      payment: paymentRecord,
      updatedSale: pendingSale || null,
      cajeraActive: database.cajeraActive !== false
    });

    // Notificar a todos los celulares de Cajera conectados por SSE Stream
    notifySseClients('payment_received', {
      payment: paymentRecord,
      cajeraActive: database.cajeraActive !== false
    });

    return res.status(200).json({
      success: true,
      message: 'Notificación de pago procesada correctamente',
      matchedSaleId: paymentRecord.matchedSaleId,
      paymentId: paymentRecord.id,
      publicTunnelUrl: publicTunnelUrl ? `${publicTunnelUrl}/api/webhook/payment` : null
    });
  } catch (error) {
    console.error('Error procesando Webhook:', error);
    return res.status(500).json({ success: false, message: 'Error interno de servidor' });
  }
});

// 2. Obtener lista de ventas
app.get('/api/sales', (req, res) => {
  res.json({ success: true, sales: database.sales });
});

// 3. Crear nueva venta pendiente
app.post('/api/sales', (req, res) => {
  const { customerName, amount } = req.body;
  if (!amount || isNaN(parseFloat(amount))) {
    return res.status(400).json({ success: false, message: 'El monto es obligatorio' });
  }

  const newSale = {
    id: `VENTA-${Math.floor(1000 + Math.random() * 9000)}`,
    customerName: customerName || 'Cliente General',
    amount: parseFloat(amount),
    status: 'PENDIENTE',
    walletUsed: null,
    operationCode: null,
    createdAt: new Date().toISOString()
  };

  // Verificar si ya llegó recientemente un pago sin vincular con este mismo monto
  const unmatchedPayment = database.payments.find(
    p => !p.matchedSaleId && Math.abs(p.amount - newSale.amount) < 0.01
  );

  if (unmatchedPayment) {
    newSale.status = 'PAGADO';
    newSale.walletUsed = unmatchedPayment.wallet;
    newSale.operationCode = unmatchedPayment.referenceCode;
    newSale.paidAt = new Date().toISOString();
    unmatchedPayment.matchedSaleId = newSale.id;
  }

  database.sales.unshift(newSale);
  saveDatabase();
  io.emit('init_data', { sales: database.sales, payments: database.payments });

  res.status(201).json({ success: true, sale: newSale });
});

// 3b. Convertir o vincular manualmente un pago capturado en una venta pagada
app.post('/api/payments/:paymentId/link', (req, res) => {
  const { paymentId } = req.params;
  const payment = database.payments.find(p => p.id === paymentId);
  if (!payment) {
    return res.status(404).json({ success: false, message: 'Pago no encontrado' });
  }
  if (payment.matchedSaleId) {
    return res.status(400).json({ success: false, message: 'Este pago ya está vinculado' });
  }

  // Buscar si hay una venta pendiente del mismo monto, o si no, crear la venta pagada automáticamente
  let targetSale = database.sales.find(
    s => s.status === 'PENDIENTE' && Math.abs(s.amount - payment.amount) < 0.01
  );

  if (targetSale) {
    targetSale.status = 'PAGADO';
    targetSale.walletUsed = payment.wallet;
    targetSale.operationCode = payment.referenceCode;
    targetSale.paidAt = new Date().toISOString();
  } else {
    targetSale = {
      id: `VENTA-${Math.floor(1000 + Math.random() * 9000)}`,
      customerName: payment.senderName || 'Cliente Yape/Plin',
      amount: payment.amount,
      status: 'PAGADO',
      walletUsed: payment.wallet,
      operationCode: payment.referenceCode,
      createdAt: new Date().toISOString(),
      paidAt: new Date().toISOString()
    };
    database.sales.unshift(targetSale);
  }

  payment.matchedSaleId = targetSale.id;
  saveDatabase();
  io.emit('init_data', { sales: database.sales, payments: database.payments });

  res.json({ success: true, sale: targetSale, payment });
});

// Clientes móviles conectados al Stream en Tiempo Real (SSE) para Celular de Cajera
let sseClients = [];

function notifySseClients(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  sseClients.forEach(client => {
    try {
      client.res.write(payload);
    } catch (e) {
      // Error escribiendo a cliente caído
    }
  });
}

// Heartbeat periódico (cada 25 segundos) para mantener vivo el túnel de Cloudflare y 4G/5G
setInterval(() => {
  const ping = `: keepalive\n\n`;
  sseClients.forEach(client => {
    try {
      client.res.write(ping);
    } catch (e) {}
  });
}, 25000);

// Endpoint SSE: Stream de Pagos en Vivo para el APK de la Cajera
app.get('/api/payments/stream', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'Access-Control-Allow-Origin': '*'
  });

  const clientId = `cajera-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
  const newClient = { id: clientId, res };
  sseClients.push(newClient);
  console.log(`📱 [STREAM CAJERA] Terminal móvil conectada (ID: ${clientId}). Total conectados: ${sseClients.length}`);

  // Enviar estado inicial inmediato al conectarse
  res.write(`event: init\ndata: ${JSON.stringify({
    status: 'connected',
    cajeraActive: database.cajeraActive !== false,
    payments: database.payments.slice(0, 30)
  })}\n\n`);

  req.on('close', () => {
    sseClients = sseClients.filter(c => c.id !== clientId);
    console.log(`📱 [STREAM CAJERA] Terminal móvil desconectada (ID: ${clientId}). Restantes: ${sseClients.length}`);
  });
});

// Endpoint: Consultar Estado de Turno / Día Libre de la Cajera
app.get('/api/caja/status', (req, res) => {
  res.json({
    success: true,
    cajeraActive: database.cajeraActive !== false
  });
});

// Endpoint: Cambiar Estado de Turno / Día Libre (Tanto Dueño como Cajera pueden activarlo/desactivarlo)
app.post('/api/caja/status', (req, res) => {
  const { active } = req.body;
  if (typeof active === 'boolean') {
    database.cajeraActive = active;
    saveDatabase();
    
    // Notificar cambio a todos (Sockets web y celulares de Cajera)
    io.emit('caja_status_changed', { cajeraActive: database.cajeraActive });
    notifySseClients('caja_status_changed', { cajeraActive: database.cajeraActive });
    
    console.log(`🔔 [ESTADO CAJA] Modo Cajera cambiado a: ${database.cajeraActive ? 'ACTIVO (En Turno)' : 'DÍA LIBRE (Silenciado)'}`);
    return res.json({ success: true, cajeraActive: database.cajeraActive });
  }
  return res.status(400).json({ success: false, message: 'Parámetro active (boolean) requerido' });
});

// 4. Obtener pagos capturados
app.get('/api/payments', (req, res) => {
  res.json({ success: true, payments: database.payments, cajeraActive: database.cajeraActive !== false });
});

// 5. Estado de salud del servicio e IPs locales + URL Remota 4G/5G
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    blascodePos: true,
    systemTime: new Date().toISOString(),
    apiSecretToken: API_SECRET_TOKEN,
    port: PORT,
    localIPs: getLocalIPs(),
    publicTunnelUrl: publicTunnelUrl ? `${publicTunnelUrl}/api/webhook/payment` : null
  });
});

// 5b. Baliza UDP de Autodescubrimiento en Red Local (Permite que el APK encuentre a la PC automáticamente aunque cambie la IP)
function startUdpDiscoveryBeacon() {
  try {
    const dgram = require('dgram');
    const udpServer = dgram.createSocket('udp4');

    udpServer.on('message', (msg, rinfo) => {
      const text = msg.toString().trim();
      if (text === 'BLASCODE_DISCOVER_POS') {
        const ips = getLocalIPs();
        const replyObj = {
          blascodePos: true,
          port: PORT,
          ip: ips.length > 0 ? ips[0].ip : null,
          remoteUrl: publicTunnelUrl ? `${publicTunnelUrl}/api/webhook/payment` : null
        };
        const replyBuf = Buffer.from(JSON.stringify(replyObj));
        udpServer.send(replyBuf, rinfo.port, rinfo.address, () => {});
      }
    });

    udpServer.on('error', () => {});
    udpServer.bind(3001, () => {
      try { udpServer.setBroadcast(true); } catch (e) {}
      console.log('📡 Radar de Autodescubrimiento Automático activo en UDP:3001');
    });
  } catch (e) {}
}

// 6. Descargar directamente el APK desde el navegador web
app.get('/descargar-apk', (req, res) => {
  const apkPath = path.join(__dirname, 'public', 'Lector-Yape-Plin-POS.apk');
  if (fs.existsSync(apkPath)) {
    res.download(apkPath, 'Lector-Yape-Plin-POS.apk');
  } else {
    res.status(404).send('El archivo APK aún no se encuentra en la carpeta public.');
  }
});

// Endpoint para Limpiar Pantalla / Cierre de Turno Protegido con PIN
app.post('/api/reset', (req, res) => {
  const { mode, pin } = req.body || {};

  if (!pin || pin.toString().trim() !== ADMIN_PIN) {
    return res.status(401).json({
      success: false,
      message: 'PIN de seguridad incorrecto. No autorizado para borrar ventas.'
    });
  }

  if (mode === 'paid_only') {
    database.sales = database.sales.filter(s => s.status !== 'PAGADO');
  } else {
    database.sales = [];
    database.payments = [];
  }
  saveDatabase();
  io.emit('init_data', { sales: database.sales, payments: database.payments });
  console.log(`🧹 [RESET] Pantalla reiniciada con PIN correcto (Modo: ${mode || 'all'}).`);
  res.json({ success: true, message: 'Pantalla reiniciada correctamente' });
});

// WebSockets Connection Event
io.on('connection', (socket) => {
  console.log(`[WEBSOCKET] Cliente conectado: ${socket.id}`);
  socket.emit('init_data', { sales: database.sales, payments: database.payments });
  if (publicTunnelUrl) {
    socket.emit('tunnel_ready', `${publicTunnelUrl}/api/webhook/payment`);
  }
  
  socket.on('disconnect', () => {
    console.log(`[WEBSOCKET] Cliente desconectado: ${socket.id}`);
  });
});

server.listen(PORT, async () => {
  console.log(`=======================================================`);
  console.log(`🚀 Servidor de Ventas & Webhook Yape/Plin iniciado`);
  console.log(`📍 URL Local (Wi-Fi): http://localhost:${PORT}`);
  console.log(`🔑 Token de Seguridad Webhook: ${API_SECRET_TOKEN}`);
  console.log(`=======================================================`);

  // Iniciar túnel seguro Cloudflare para conexión 4G/5G y radar de autodescubrimiento Wi-Fi
  startUdpDiscoveryBeacon();
  startCloudflareTunnel();
});

let cloudflaredProc = null;
let tunnelRetryTimer = null;

function startCloudflareTunnel() {
  const { spawn } = require('child_process');
  const possiblePaths = [
    path.join(__dirname, 'cloudflared.exe'),
    path.join(__dirname, '..', 'cloudflared.exe')
  ];

  const binaryPath = possiblePaths.find(p => fs.existsSync(p));

  if (!binaryPath) {
    console.log('⚠️ cloudflared.exe no encontrado en la carpeta del aplicativo.');
    return;
  }

  // Si ya hay un proceso previo, detenerlo limpiamente antes de reiniciar
  if (cloudflaredProc) {
    try { cloudflaredProc.kill(); } catch (e) {}
    cloudflaredProc = null;
  }

  console.log(`⚡ Iniciando Túnel Seguro Cloudflare (4G/5G) automáticamente...`);
  try {
    cloudflaredProc = spawn(binaryPath, [
      'tunnel',
      '--edge-ip-version', '4',
      '--no-autoupdate',
      '--url', `http://localhost:${PORT}`
    ]);

    function handleData(data) {
      const text = data.toString();
      const match = text.match(/https:\/\/([a-zA-Z0-9-]+\.trycloudflare\.com)/);
      if (match && match[1]) {
        const fullUrl = `https://${match[1]}`;
        if (publicTunnelUrl !== fullUrl) {
          publicTunnelUrl = fullUrl;
          console.log(`\n=======================================================`);
          console.log(`🌍 URL REMOTA 4G/5G ACTIVA (Cloudflare):`);
          console.log(`👉 ${publicTunnelUrl}/api/webhook/payment`);
          console.log(`=======================================================\n`);
          io.emit('tunnel_ready', `${publicTunnelUrl}/api/webhook/payment`);
        }
      }
    }

    cloudflaredProc.stdout.on('data', handleData);
    cloudflaredProc.stderr.on('data', handleData);

    cloudflaredProc.on('error', (err) => {
      console.error('Error al iniciar cloudflared:', err.message);
    });

    cloudflaredProc.on('close', (code) => {
      console.log(`[TUNNEL] Proceso de túnel finalizado (código ${code}).`);
      publicTunnelUrl = null;
      io.emit('tunnel_closed');

      // Reintento automático infinito con backoff
      if (!tunnelRetryTimer) {
        tunnelRetryTimer = setTimeout(() => {
          tunnelRetryTimer = null;
          console.log('🔄 Reconectando túnel 4G/5G automáticamente...');
          startCloudflareTunnel();
        }, 7000);
      }
    });
  } catch (e) {
    console.error('Error al lanzar proceso cloudflared:', e.message);
  }
}

process.on('SIGINT', () => {
  if (cloudflaredProc) {
    try { cloudflaredProc.kill(); } catch (e) {}
  }
  process.exit();
});

process.on('exit', () => {
  if (cloudflaredProc) {
    try { cloudflaredProc.kill(); } catch (e) {}
  }
});
