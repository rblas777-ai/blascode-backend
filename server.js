const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { initCloudDb, persistTenant, deleteTenantFromDb, persistMeta, getDbStatus } = require('./db');

// Blindaje global de proceso: evitar que errores de red/sockets transitorios apaguen el servidor en producción
process.on('unhandledRejection', (reason) => {
  console.error('⚠️ [UnhandledRejection capturado]:', reason && reason.message ? reason.message : reason);
});
process.on('uncaughtException', (err) => {
  console.error('⚠️ [UncaughtException capturado]:', err && err.stack ? err.stack : err);
});

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST', 'PUT', 'DELETE']
  }
});

const PORT = process.env.PORT || 3000;
const API_SECRET_TOKEN = process.env.API_SECRET_TOKEN || 'MI_SECRET_TOKEN_YAPE_PLIN_2026';
const ADMIN_PIN = process.env.ADMIN_PIN || '2021';
const SUPER_ADMIN_KEY = process.env.SUPER_ADMIN_KEY || 'BLASCODE2026';
const DEFAULT_TENANT_ID = (process.env.DEFAULT_TENANT_ID || 'PILOTO-01').toUpperCase();
const DB_FILE = path.join(__dirname, 'database.json');
let publicTunnelUrl = null;

app.use(cors());
app.use(express.json());

// Resolver archivos públicos priorizando la raíz del repositorio (donde se suben actualizaciones desde GitHub Web) y luego /public
function resolvePublicFile(filename) {
  const inRoot = path.join(__dirname, filename);
  if (fs.existsSync(inRoot)) return inRoot;
  const inPublic = path.join(__dirname, 'public', filename);
  if (fs.existsSync(inPublic)) return inPublic;
  return inPublic;
}

app.get('/', (req, res) => res.sendFile(resolvePublicFile('index.html')));
app.get('/logo_blascode.png', (req, res) => res.sendFile(resolvePublicFile('logo_blascode.png')));
app.get('/favicon.ico', (req, res) => res.sendFile(resolvePublicFile('favicon.ico')));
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

// Fecha actual en zona horaria Perú (UTC-5) formato YYYY-MM-DD
function getPeruDateString(offsetDays = 0) {
  const now = new Date();
  const peruMs = now.getTime() - 5 * 60 * 60 * 1000 + offsetDays * 24 * 60 * 60 * 1000;
  return new Date(peruMs).toISOString().slice(0, 10);
}

const PAYMENT_RETENTION_DAYS = 15;

function getPeruDateFromIso(isoStr) {
  if (!isoStr) return '';
  const ms = Date.parse(isoStr);
  if (isNaN(ms)) return '';
  return new Date(ms - 5 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function isPaymentFromTodayPeru(payment) {
  if (!payment || !payment.receivedAt) return true;
  const payDate = getPeruDateFromIso(payment.receivedAt);
  if (!payDate) return true;
  return payDate === getPeruDateString();
}

const BRANCH_COLOR_PALETTE = [
  '#1D4ED8', // Azul Ejecutivo
  '#047857', // Esmeralda
  '#7C3AED', // Violeta
  '#B45309', // Ámbar
  '#BE185D', // Coral
  '#0E7490'  // Turquesa
];

function resolveBranchColor(branchName, explicitColor) {
  if (typeof explicitColor === 'string' && /^#[0-9A-Fa-f]{6}$/.test(explicitColor.trim())) {
    return explicitColor.trim().toUpperCase();
  }
  const clean = String(branchName || 'Sucursal').trim().toLowerCase();
  let hash = 0;
  for (let i = 0; i < clean.length; i++) {
    hash = ((hash << 5) - hash + clean.charCodeAt(i)) | 0;
  }
  return BRANCH_COLOR_PALETTE[Math.abs(hash) % BRANCH_COLOR_PALETTE.length];
}

// Retención automática: conserva únicamente los últimos 15 días (hora Perú) para mantener el servidor liviano
function pruneOldPayments(tenant) {
  if (!tenant || !Array.isArray(tenant.payments)) return false;
  const cutoffDate = getPeruDateString(-(PAYMENT_RETENTION_DAYS - 1));
  const before = tenant.payments.length;
  let filtered = tenant.payments.filter(p => {
    const d = getPeruDateFromIso(p && p.receivedAt);
    return !d || d >= cutoffDate;
  });
  if (filtered.length > 1500) {
    filtered = filtered.slice(0, 1500);
  }
  if (filtered.length !== before) {
    tenant.payments = filtered;
    return true;
  }
  return false;
}

// Sumar N meses calendario exactos respetando el día fijo de cobro (ej: 21 Dic -> 21 Ene -> 21 Feb)
function addExactCalendarMonths(baseDateStr, monthsToAdd = 1, preferredDay = null) {
  const ref = (baseDateStr && /^\d{4}-\d{2}-\d{2}$/.test(baseDateStr)) ? baseDateStr : getPeruDateString();
  const [y, m, d] = ref.split('-').map(n => parseInt(n, 10));
  const targetDay = preferredDay && preferredDay >= 1 && preferredDay <= 31 ? preferredDay : d;
  const totalMonths = (m - 1) + monthsToAdd;
  const newYear = y + Math.floor(totalMonths / 12);
  const newMonthIdx = ((totalMonths % 12) + 12) % 12; // 0..11
  const lastDayOfTargetMonth = new Date(Date.UTC(newYear, newMonthIdx + 1, 0)).getUTCDate();
  const finalDay = Math.min(targetDay, lastDayOfTargetMonth);
  const mm = String(newMonthIdx + 1).padStart(2, '0');
  const dd = String(finalDay).padStart(2, '0');
  return `${newYear}-${mm}-${dd}`;
}

function formatDatePeruHuman(yyyyMmDd) {
  if (!yyyyMmDd || !/^\d{4}-\d{2}-\d{2}$/.test(yyyyMmDd)) return yyyyMmDd || '-';
  const [y, m, d] = yyyyMmDd.split('-');
  return `${d}/${m}/${y}`;
}

function createDefaultTenantRecord(id, name, ownerName, apiKey, existingSales = [], existingPayments = [], cajeraActive = true) {
  const todayPeru = getPeruDateString();
  const billingDay = parseInt(todayPeru.split('-')[2], 10) || 1;
  return {
    id: id.toUpperCase(),
    name,
    ownerName: ownerName || name,
    phone: '',
    apiKey: apiKey || API_SECRET_TOKEN,
    adminPin: ADMIN_PIN,
    active: true,
    monthlyFee: 30.0,
    billingDay,
    graceDays: 1,
    expiresAt: addExactCalendarMonths(todayPeru, 1, billingDay),
    suspendMessage: '',
    cajeraActive: cajeraActive !== false,
    multiBranch: false,
    createdAt: new Date().toISOString(),
    lastPaymentAt: existingPayments.length > 0 ? existingPayments[0].receivedAt : null,
    billingHistory: [],
    sales: Array.isArray(existingSales) ? existingSales : [],
    payments: Array.isArray(existingPayments) ? existingPayments : []
  };
}

// Cargar o migrar automáticamente base de datos a formato Multi-Negocio v2
function loadDatabase() {
  let rawParsed = null;
  try {
    if (fs.existsSync(DB_FILE)) {
      const raw = fs.readFileSync(DB_FILE, 'utf-8');
      rawParsed = JSON.parse(raw);
    }
  } catch (err) {
    console.error('Error leyendo database.json:', err);
  }

  // Si ya está en formato v2 Multi-Negocio
  if (rawParsed && rawParsed.version === 2 && rawParsed.tenants) {
    if (!rawParsed.appRelease) {
      rawParsed.appRelease = {
        versionCode: 3,
        versionName: '2.0.0',
        apkUrl: '/descargar-apk',
        notes: 'Modo Multi-Negocio con Código de Tienda, Control de Licencias y Auto-Actualización OTA.',
        mandatory: false,
        updatedAt: new Date().toISOString()
      };
    }
    if (!rawParsed.receiptCounters || typeof rawParsed.receiptCounters !== 'object') {
      rawParsed.receiptCounters = {};
    }
    if (!rawParsed.tenants[DEFAULT_TENANT_ID]) {
      rawParsed.tenants[DEFAULT_TENANT_ID] = createDefaultTenantRecord(
        DEFAULT_TENANT_ID,
        'Minimarket El Piloto',
        'El Piloto',
        API_SECRET_TOKEN
      );
    }
    return rawParsed;
  }

  // Migración automática transparente desde formato v1 (conserva ventas y pagos existentes)
  const legacySales = rawParsed && Array.isArray(rawParsed.sales) ? rawParsed.sales : [];
  const legacyPayments = rawParsed && Array.isArray(rawParsed.payments) ? rawParsed.payments : [];
  const legacyCajera = rawParsed && typeof rawParsed.cajeraActive === 'boolean' ? rawParsed.cajeraActive : true;

  console.log('🔄 Migrando database.json automáticamente a arquitectura Multi-Negocio v2...');
  return {
    version: 2,
    receiptCounters: {},
    appRelease: {
      versionCode: 3,
      versionName: '2.0.0',
      apkUrl: '/descargar-apk',
      notes: 'Modo Multi-Negocio con Código de Tienda, Control de Licencias y Auto-Actualización OTA.',
      mandatory: false,
      updatedAt: new Date().toISOString()
    },
    tenants: {
      'PILOTO-01': createDefaultTenantRecord(
        'PILOTO-01',
        'Minimarket El Piloto',
        'El Piloto',
        API_SECRET_TOKEN,
        legacySales,
        legacyPayments,
        legacyCajera
      ),
      'DANNY-02': createDefaultTenantRecord(
        'DANNY-02',
        'Tienda Danny Revelo',
        'Danny Revelo',
        API_SECRET_TOKEN,
        [],
        [],
        true
      )
    }
  };
}

function saveDatabase(changedTenant = null, metaChanged = false) {
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(database, null, 2), 'utf-8');
  } catch (err) {
    console.error('Error guardando database.json:', err);
  }
  if (changedTenant) {
    persistTenant(changedTenant);
  }
  if (metaChanged) {
    if (database.appRelease) persistMeta('appRelease', database.appRelease);
    if (database.receiptCounters) persistMeta('receiptCounters', database.receiptCounters);
  }
}

// Correlativos de comprobantes por año (persistentes en PostgreSQL, 0 duplicados)
function getMaxExistingReceiptNumber(year) {
  let maxNum = 0;
  const rx = new RegExp(`^BC-${year}-(\\d+)$`, 'i');
  for (const t of Object.values(database.tenants || {})) {
    for (const r of (Array.isArray(t.billingHistory) ? t.billingHistory : [])) {
      const m = String(r.receiptNo || '').match(rx);
      if (m) {
        const n = parseInt(m[1], 10) || 0;
        if (n > maxNum) maxNum = n;
      }
    }
  }
  return maxNum;
}

function receiptNoExists(receiptNo) {
  const target = String(receiptNo || '').toUpperCase();
  for (const t of Object.values(database.tenants || {})) {
    if ((Array.isArray(t.billingHistory) ? t.billingHistory : []).some(r => String(r.receiptNo || '').toUpperCase() === target)) {
      return true;
    }
  }
  return false;
}

function peekNextReceiptNo(year) {
  if (!database.receiptCounters || typeof database.receiptCounters !== 'object') {
    database.receiptCounters = {};
  }
  const stored = parseInt(database.receiptCounters[year], 10) || 0;
  const existing = getMaxExistingReceiptNumber(year);
  let nextNum = Math.max(stored, existing) + 1;
  while (receiptNoExists(`BC-${year}-${String(nextNum).padStart(4, '0')}`)) {
    nextNum++;
  }
  return `BC-${year}-${String(nextNum).padStart(4, '0')}`;
}

function allocateNextReceiptNo(year) {
  if (!database.receiptCounters || typeof database.receiptCounters !== 'object') {
    database.receiptCounters = {};
  }
  const stored = parseInt(database.receiptCounters[year], 10) || 0;
  const existing = getMaxExistingReceiptNumber(year);
  let nextNum = Math.max(stored, existing) + 1;
  while (receiptNoExists(`BC-${year}-${String(nextNum).padStart(4, '0')}`)) {
    nextNum++;
  }
  database.receiptCounters[year] = nextNum;
  return `BC-${year}-${String(nextNum).padStart(4, '0')}`;
}

const database = loadDatabase();
saveDatabase();

// Normalizar código de negocio (mayúsculas, letras/números/guion)
function normalizeTenantId(raw) {
  if (!raw || typeof raw !== 'string') return '';
  return raw.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
}

// Resolver negocio desde header, query o body (con retrocompatibilidad para APK v1)
function resolveTenant(req, allowDefaultFallback = true) {
  const rawId =
    req.headers['x-tenant-id'] ||
    (req.query && req.query.tenant) ||
    (req.body && req.body.tenantId) ||
    '';

  const cleanId = normalizeTenantId(rawId);
  if (cleanId) {
    return database.tenants[cleanId] || null;
  }

  // Si no enviaron tenantId (APK antiguo v1), buscar si el API key es exclusivo de un negocio
  const tokenHeader = req.headers['x-api-key'] || req.headers['authorization'];
  const cleanToken = tokenHeader ? tokenHeader.replace('Bearer ', '').trim() : '';
  if (cleanToken && cleanToken !== API_SECRET_TOKEN) {
    const matchedByKey = Object.values(database.tenants).find(t => t.apiKey === cleanToken);
    if (matchedByKey) return matchedByKey;
  }

  if (allowDefaultFallback) {
    return database.tenants[DEFAULT_TENANT_ID] || Object.values(database.tenants)[0] || null;
  }
  return null;
}

// Calcular días restantes hasta vencimiento de licencia (en hora Perú UTC-5)
function getDaysUntilExpiry(expiresAt) {
  if (!expiresAt || !/^\d{4}-\d{2}-\d{2}$/.test(expiresAt)) return 9999;
  const todayStr = getPeruDateString();
  const todayMs = new Date(`${todayStr}T00:00:00Z`).getTime();
  const expMs = new Date(`${expiresAt}T00:00:00Z`).getTime();
  return Math.round((expMs - todayMs) / (24 * 60 * 60 * 1000));
}

// Construir mensaje ejecutivo moderno cuando se suspende o bloquea por falta de pago
function buildExecutiveSuspensionMessage(tenant, isManual = false) {
  if (tenant.suspendMessage && tenant.suspendMessage.trim()) {
    return tenant.suspendMessage.trim();
  }
  const fee = Number(tenant.monthlyFee || 30).toFixed(2);
  const dueHuman = formatDatePeruHuman(tenant.expiresAt);
  if (isManual) {
    return `Estimado cliente de ${tenant.name}: le informamos que su servicio BlasCode POS ha sido suspendido administrativamente. Para reactivarlo de inmediato, comuníquese con Soporte Ejecutivo BlasCode al WhatsApp +51 940 787 433.`;
  }
  return `Estimado cliente de ${tenant.name}: le informamos que su servicio BlasCode POS (cuota mensual S/ ${fee}, vencida el ${dueHuman}) ha sido suspendido automáticamente tras cumplirse el periodo de gracia. Para reactivar su servicio en menos de 1 minuto, realice su pago vía Yape o Plin al 940 787 433 y envíe su constancia a Soporte BlasCode.`;
}

function buildDeletedAccountMessage(tenantId) {
  const code = tenantId ? ` (${tenantId})` : '';
  return `Estimado cliente${code}: le informamos que su cuenta ha sido dada de baja en BlasCode POS. Para mayor información o reactivación del servicio, comuníquese con Soporte Ejecutivo BlasCode al WhatsApp +51 940 787 433.`;
}

function getExplicitTenantId(req) {
  const raw = req.headers['x-tenant-id'] || (req.query && req.query.tenant) || (req.body && req.body.tenantId) || '';
  return normalizeTenantId(raw);
}

// Verificar si la licencia de un negocio está activa, en periodo de gracia o bloqueada automáticamente
function evaluateTenantLicense(tenant) {
  if (!tenant) {
    return { valid: false, reason: 'NOT_FOUND', daysRemaining: -1, graceDays: 1, inGracePeriod: false, expiringSoon: false, message: 'Código de negocio no encontrado.' };
  }
  const graceDays = typeof tenant.graceDays === 'number' && tenant.graceDays >= 0 ? tenant.graceDays : 1;
  const daysRemaining = getDaysUntilExpiry(tenant.expiresAt);

  if (!tenant.active) {
    return {
      valid: false,
      reason: 'SUSPENDED',
      daysRemaining,
      graceDays,
      inGracePeriod: false,
      expiringSoon: false,
      message: buildExecutiveSuspensionMessage(tenant, true)
    };
  }

  // Bloqueo automático al cumplirse el vencimiento + días de gracia
  if (daysRemaining < -graceDays) {
    return {
      valid: false,
      reason: 'EXPIRED',
      daysRemaining,
      graceDays,
      inGracePeriod: false,
      expiringSoon: false,
      message: buildExecutiveSuspensionMessage(tenant, false)
    };
  }

  // Periodo de gracia (ej: venció ayer, hoy sigue activo como cortesía antes del bloqueo automático a las 00:00)
  if (daysRemaining < 0 && Math.abs(daysRemaining) <= graceDays) {
    const graceLeft = graceDays + daysRemaining; // 0 = último día de gracia
    const fee = Number(tenant.monthlyFee || 30).toFixed(2);
    return {
      valid: true,
      reason: 'GRACE_PERIOD',
      daysRemaining,
      graceDays,
      inGracePeriod: true,
      expiringSoon: true,
      message: `⚠️ Periodo de Gracia (${graceLeft === 0 ? 'Último día' : graceLeft + ' día(s) restantes'}): tu cuota mensual de S/ ${fee} venció el ${formatDatePeruHuman(tenant.expiresAt)}. Regulariza hoy por Yape/Plin al 940 787 433 para evitar el bloqueo automático a medianoche.`
    };
  }

  return {
    valid: true,
    reason: daysRemaining <= 3 ? 'EXPIRING_SOON' : 'OK',
    daysRemaining,
    graceDays,
    inGracePeriod: false,
    expiringSoon: daysRemaining >= 0 && daysRemaining <= 3,
    message: daysRemaining <= 3
      ? `Tu suscripción BlasCode POS (S/ ${Number(tenant.monthlyFee || 30).toFixed(2)}) vence ${daysRemaining === 0 ? 'HOY' : 'en ' + daysRemaining + ' día(s)'} (${formatDatePeruHuman(tenant.expiresAt)}).`
      : 'Licencia activa'
  };
}

// Middleware: autenticar negocio + token + licencia para Webhook
function verifyWebhookTenant(req, res, next) {
  const explicitId = getExplicitTenantId(req);
  if (explicitId && !database.tenants[explicitId]) {
    return res.status(403).json({
      success: false,
      licenseExpired: true,
      reason: 'DELETED',
      tenantId: explicitId,
      businessName: explicitId,
      message: buildDeletedAccountMessage(explicitId)
    });
  }

  const tenant = resolveTenant(req, true);
  if (!tenant) {
    return res.status(404).json({
      success: false,
      message: 'Código de negocio no registrado en BlasCode POS.'
    });
  }

  const tokenHeader = req.headers['x-api-key'] || req.headers['authorization'];
  const cleanToken = tokenHeader ? tokenHeader.replace('Bearer ', '').trim() : '';

  if (!cleanToken || cleanToken !== tenant.apiKey) {
    return res.status(401).json({
      success: false,
      message: `No autorizado: Clave Secreta inválida para el negocio ${tenant.id}.`
    });
  }

  const license = evaluateTenantLicense(tenant);
  if (!license.valid) {
    return res.status(403).json({
      success: false,
      licenseExpired: true,
      reason: license.reason,
      tenantId: tenant.id,
      businessName: tenant.name,
      message: license.message
    });
  }

  req.tenant = tenant;
  next();
}

// Middleware: autenticar Super-Admin (Roberto Blas)
function verifySuperAdmin(req, res, next) {
  const key = (req.headers['x-super-admin-key'] || (req.query && req.query.key) || '').toString().trim();
  if (!key || key !== SUPER_ADMIN_KEY) {
    return res.status(401).json({
      success: false,
      message: 'Acceso denegado: Clave Maestra Super-Admin incorrecta.'
    });
  }
  next();
}

// =========================================================================
// GESTIÓN DE SALAS AISLADAS SSE (CAJERAS) Y SOCKET.IO (PANEL WEB)
// =========================================================================
let sseClients = [];

function notifySseClients(tenantId, event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  const tenant = database.tenants[tenantId];
  const devicesMap = (tenant && tenant.devices && typeof tenant.devices === 'object') ? tenant.devices : {};

  sseClients.forEach(client => {
    if (client.tenantId === tenantId) {
      // Si es un pago entrante, NO enviarlo a cajeras pausadas (vacaciones) ni anuladas/revocadas
      if (event === 'payment_received' && client.deviceId) {
        const dev = devicesMap[client.deviceId];
        if (dev && (dev.paused || dev.revoked)) {
          return;
        }
      }
      try {
        client.res.write(payload);
      } catch (e) {}
    }
  });
}

function notifySingleSseDevice(tenantId, targetDeviceId, event, data) {
  if (!targetDeviceId) return 0;
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  let sent = 0;
  sseClients.forEach(client => {
    if (client.tenantId === tenantId && client.deviceId === targetDeviceId) {
      try {
        client.res.write(payload);
        sent++;
      } catch (e) {}
    }
  });
  return sent;
}

function getConnectedCashiersCount(tenantId) {
  return sseClients.filter(c => c.tenantId === tenantId).length;
}

function ensureTenantDevices(tenant) {
  if (!tenant.devices || typeof tenant.devices !== 'object') {
    tenant.devices = {};
  }
  return tenant.devices;
}

function normalizeDeviceId(raw) {
  if (!raw || typeof raw !== 'string') return '';
  return raw.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 48);
}

// Middleware: permite acceso al Dueño del negocio (X-Api-Key) o al Super-Admin (X-Super-Admin-Key)
function verifyOwnerOrSuperAdmin(req, res, next) {
  const tenant = resolveTenant(req, true);
  if (!tenant) {
    return res.status(404).json({ success: false, message: 'Negocio no encontrado.' });
  }

  const superKey = (req.headers['x-super-admin-key'] || (req.query && req.query.key) || '').toString().trim();
  if (superKey && superKey === SUPER_ADMIN_KEY) {
    req.tenant = tenant;
    req.isSuperAdmin = true;
    return next();
  }

  const tokenHeader = req.headers['x-api-key'] || req.headers['authorization'];
  const cleanToken = tokenHeader ? tokenHeader.replace('Bearer ', '').trim() : '';
  if (cleanToken && cleanToken === tenant.apiKey) {
    req.tenant = tenant;
    return next();
  }

  return res.status(401).json({
    success: false,
    message: 'No autorizado: se requiere clave de administrador de la tienda.'
  });
}

// Expulsar en tiempo real a un dispositivo específico (o a todos los de un negocio si targetDeviceId === null)
function disconnectAndRevokeSse(tenantId, targetDeviceId, reason, message) {
  const payload = `event: device_revoked\ndata: ${JSON.stringify({
    revoked: true,
    wipeData: true,
    reason: reason || 'REVOKED',
    message: message || 'Tu acceso fue revocado por el dueño de la tienda.'
  })}\n\n`;

  const remaining = [];
  let kickedCount = 0;

  for (const client of sseClients) {
    const sameTenant = client.tenantId === tenantId;
    const sameDevice = targetDeviceId === null || (client.deviceId && client.deviceId === targetDeviceId);
    if (sameTenant && sameDevice) {
      kickedCount++;
      try {
        client.res.write(payload);
        client.res.end();
      } catch (e) {}
    } else {
      remaining.push(client);
    }
  }
  sseClients = remaining;
  return kickedCount;
}

// Heartbeat periódico (cada 25 segundos) para mantener vivo Render / Cloudflare y 4G/5G y limpiar sockets caídos
setInterval(() => {
  const ping = `: keepalive\n\n`;
  const alive = [];
  for (const client of sseClients) {
    if (!client || !client.res || client.res.writableEnded || client.res.destroyed) {
      continue;
    }
    try {
      client.res.write(ping);
      alive.push(client);
    } catch (e) {
      try { client.res.end(); } catch (_) {}
    }
  }
  if (alive.length !== sseClients.length) {
    sseClients = alive;
  }
}, 25000);

// Vigilante automático de vencimientos (cada 5 minutos): notifica bloqueo automático en tiempo real al cumplirse el periodo de gracia
const lastKnownLicenseState = {};
setInterval(() => {
  try {
    for (const tenant of Object.values(database.tenants || {})) {
      const lic = evaluateTenantLicense(tenant);
      const prev = lastKnownLicenseState[tenant.id];
      if (prev === true && lic.valid === false) {
        console.log(`🔒 [BLOQUEO AUTOMÁTICO][${tenant.id}] Plazo y gracia cumplidos. Enviando aviso ejecutivo en vivo.`);
        notifySseClients(tenant.id, 'license_status', {
          active: false,
          reason: lic.reason,
          message: lic.message,
          expiresAt: tenant.expiresAt
        });
        io.to(`tenant:${tenant.id}`).emit('license_status', {
          active: false,
          reason: lic.reason,
          message: lic.message,
          expiresAt: tenant.expiresAt
        });
      }
      lastKnownLicenseState[tenant.id] = lic.valid;
    }
  } catch (e) {}
}, 5 * 60 * 1000);

// =========================================================================
// RUTA DEL PANEL SUPER-ADMIN Y COMPROBANTES DIGITALES OFICIALES
// =========================================================================
app.get('/admin', (req, res) => {
  res.sendFile(resolvePublicFile('admin.html'));
});

app.get('/comprobante/:receiptNo', (req, res) => {
  res.sendFile(resolvePublicFile('comprobante.html'));
});

app.get('/api/comprobante/:receiptNo', (req, res) => {
  const target = (req.params.receiptNo || '').trim().toUpperCase();
  for (const tenant of Object.values(database.tenants || {})) {
    const history = Array.isArray(tenant.billingHistory) ? tenant.billingHistory : [];
    const found = history.find(r => (r.receiptNo || '').toUpperCase() === target);
    if (found) {
      return res.json({
        success: true,
        receipt: found,
        business: {
          id: tenant.id,
          name: tenant.name,
          ownerName: tenant.ownerName || tenant.name,
          phone: tenant.phone || '',
          expiresAt: tenant.expiresAt
        },
        issuer: {
          company: 'BlasCode Perú — Soluciones POS & Cobros Digitales',
          owner: 'Roberto Blas',
          whatsapp: '+51 940 787 433',
          yapePlin: '940 787 433',
          city: 'Lima, Perú'
        }
      });
    }
  }
  return res.status(404).json({ success: false, message: 'Comprobante digital no encontrado.' });
});

// =========================================================================
// ENDPOINTS PÚBLICOS DE VERSIÓN OTA (AUTO-ACTUALIZADOR APK) Y VERIFICACIÓN
// =========================================================================
app.get('/api/app/version', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  const release = database.appRelease || {};
  const apkPath = resolvePublicFile('Lector-Yape-Plin-POS.apk');
  const apkSizeBytes = fs.existsSync(apkPath) ? fs.statSync(apkPath).size : 0;

  // Si el APK envía su negocio o dispositivo y la cuenta está bloqueada/suspendida/dada de baja o revocada, NO ofrecer actualización OTA
  const rawTenantId = req.headers['x-tenant-id'] || (req.query && req.query.tenant) || '';
  const cleanTenantId = normalizeTenantId(rawTenantId);
  if (cleanTenantId && !database.tenants[cleanTenantId]) {
    return res.json({
      success: true,
      updateBlocked: true,
      licenseValid: false,
      deviceRevoked: false,
      versionCode: 0,
      versionName: release.versionName || '2.0.0',
      apkUrl: '',
      apkSizeBytes: 0,
      notes: buildDeletedAccountMessage(cleanTenantId),
      mandatory: false,
      updatedAt: release.updatedAt || new Date().toISOString()
    });
  }
  if (cleanTenantId && database.tenants[cleanTenantId]) {
    const tenant = database.tenants[cleanTenantId];
    const license = evaluateTenantLicense(tenant);
    const deviceId = normalizeDeviceId(req.headers['x-device-id'] || (req.query && req.query.deviceId) || '');
    const devices = ensureTenantDevices(tenant);
    const isRevoked = Boolean(deviceId && devices[deviceId] && devices[deviceId].revoked);
    const isPaused = Boolean(deviceId && devices[deviceId] && devices[deviceId].paused);

    if (!license.valid || isRevoked || isPaused) {
      return res.json({
        success: true,
        updateBlocked: true,
        licenseValid: license.valid,
        deviceRevoked: isRevoked,
        versionCode: 0,
        versionName: release.versionName || '2.0.0',
        apkUrl: '',
        apkSizeBytes: 0,
        notes: license.message || 'Servicio suspendido.',
        mandatory: false,
        updatedAt: release.updatedAt || new Date().toISOString()
      });
    }
  }

  res.json({
    success: true,
    updateBlocked: false,
    versionCode: release.versionCode || 3,
    versionName: release.versionName || '2.0.0',
    apkUrl: release.apkUrl || '/descargar-apk',
    apkSizeBytes,
    notes: release.notes || '',
    mandatory: Boolean(release.mandatory),
    updatedAt: release.updatedAt || new Date().toISOString()
  });
});

// Verificar código de negocio, clave, licencia y si el dispositivo fue revocado
app.get('/api/tenant/verify', (req, res) => {
  const explicitId = getExplicitTenantId(req);
  if (explicitId && !database.tenants[explicitId]) {
    return res.json({
      success: true,
      tenantId: explicitId,
      businessName: explicitId,
      ownerName: '',
      licenseValid: false,
      licenseReason: 'DELETED',
      licenseMessage: buildDeletedAccountMessage(explicitId),
      daysRemaining: -1,
      expiringSoon: false,
      expiresAt: '',
      cajeraActive: false,
      multiBranch: false,
      deviceRevoked: false
    });
  }

  const tenant = resolveTenant(req, false) || resolveTenant(req, true);
  if (!tenant) {
    return res.status(404).json({
      success: false,
      message: 'Código de negocio no encontrado.'
    });
  }

  const deviceId = normalizeDeviceId(req.headers['x-device-id'] || (req.query && req.query.deviceId) || '');
  const devices = ensureTenantDevices(tenant);
  if (deviceId && devices[deviceId] && devices[deviceId].revoked) {
    return res.status(403).json({
      success: false,
      deviceRevoked: true,
      wipeData: true,
      message: 'Tu acceso fue revocado por el dueño de la tienda. Este dispositivo ya no tiene autorización.'
    });
  }

  const tokenHeader = req.headers['x-api-key'] || req.headers['authorization'];
  const cleanToken = tokenHeader ? tokenHeader.replace('Bearer ', '').trim() : '';
  if (cleanToken && cleanToken !== tenant.apiKey) {
    return res.status(401).json({
      success: false,
      deviceRevoked: Boolean(deviceId),
      wipeData: Boolean(deviceId),
      message: 'La clave secreta de la tienda fue cambiada o es incorrecta.'
    });
  }

  const license = evaluateTenantLicense(tenant);
  const authenticated = Boolean(cleanToken && cleanToken === tenant.apiKey);
  res.json({
    success: true,
    tenantId: tenant.id,
    businessName: tenant.name,
    ownerName: tenant.ownerName,
    licenseValid: license.valid,
    licenseReason: license.reason,
    licenseMessage: license.message,
    daysRemaining: license.daysRemaining,
    expiringSoon: license.expiringSoon,
    expiresAt: tenant.expiresAt,
    cajeraActive: tenant.cajeraActive !== false,
    multiBranch: Boolean(tenant.multiBranch),
    deviceRevoked: false,
    ...(authenticated ? { adminPin: tenant.adminPin || ADMIN_PIN } : {})
  });
});

// Login por PIN de 4 dígitos para el Panel Web POS del cliente (/?tenant=CODIGO)
app.post('/api/tenant/pin-login', (req, res) => {
  const explicitId = getExplicitTenantId(req);
  if (explicitId && !database.tenants[explicitId]) {
    return res.status(403).json({
      success: false,
      licenseExpired: true,
      reason: 'DELETED',
      message: buildDeletedAccountMessage(explicitId)
    });
  }
  const tenant = resolveTenant(req, true);
  if (!tenant) {
    return res.status(404).json({ success: false, message: 'Negocio no encontrado.' });
  }
  const license = evaluateTenantLicense(tenant);
  if (!license.valid) {
    return res.status(403).json({
      success: false,
      licenseExpired: true,
      reason: license.reason,
      tenantId: tenant.id,
      businessName: tenant.name,
      message: license.message
    });
  }
  const entered = ((req.body && req.body.pin) || '').toString().trim();
  const expected = (tenant.adminPin || ADMIN_PIN).toString().trim();
  if (!entered || entered !== expected) {
    return res.status(401).json({ success: false, message: 'PIN incorrecto. Verifica con el dueño del negocio.' });
  }
  return res.json({
    success: true,
    tenantId: tenant.id,
    businessName: tenant.name
  });
});

// =========================================================================
// GESTIÓN Y EXPULSIÓN REMOTA DE CAJERAS / DISPOSITIVOS POR NEGOCIO
// =========================================================================

// Listar todos los celulares cajeras registrados de este negocio
app.get('/api/devices', verifyOwnerOrSuperAdmin, (req, res) => {
  const tenant = req.tenant;
  const devicesMap = ensureTenantDevices(tenant);
  const onlineDeviceIds = new Set(
    sseClients
      .filter(c => c.tenantId === tenant.id && c.deviceId)
      .map(c => c.deviceId)
  );
  const legacyOnlineCount = sseClients.filter(c => c.tenantId === tenant.id && !c.deviceId).length;

  const list = Object.values(devicesMap)
    .map(d => ({
      ...d,
      paused: Boolean(d.paused),
      online: !d.revoked && onlineDeviceIds.has(d.deviceId)
    }))
    .sort((a, b) => {
      if (a.revoked !== b.revoked) return a.revoked ? 1 : -1;
      if (a.online !== b.online) return a.online ? -1 : 1;
      return (b.lastSeenAt || '').localeCompare(a.lastSeenAt || '');
    });

  res.json({
    success: true,
    tenantId: tenant.id,
    businessName: tenant.name,
    legacyOnlineCount,
    devices: list
  });
});

// Expulsar / Revocar acceso a una cajera específica en tiempo real (< 1 segundo)
app.post('/api/devices/:deviceId/revoke', verifyOwnerOrSuperAdmin, (req, res) => {
  const tenant = req.tenant;
  const deviceId = normalizeDeviceId(req.params.deviceId);
  if (!deviceId) {
    return res.status(400).json({ success: false, message: 'ID de dispositivo inválido.' });
  }

  const devicesMap = ensureTenantDevices(tenant);
  const existing = devicesMap[deviceId] || {
    deviceId,
    deviceName: (req.body && req.body.deviceName) || 'Dispositivo Cajera',
    role: 'CASHIER',
    firstSeenAt: new Date().toISOString()
  };

  existing.revoked = true;
  existing.revokedAt = new Date().toISOString();
  devicesMap[deviceId] = existing;
  saveDatabase(tenant);

  const kickedNow = disconnectAndRevokeSse(
    tenant.id,
    deviceId,
    'REVOKED',
    'Tu acceso fue revocado por el dueño de la tienda. Se ha borrado el historial y desconectado el servicio.'
  );

  io.to(`tenant:${tenant.id}`).emit('devices_updated', { tenantId: tenant.id });
  console.log(`🚫 [EXPULSIÓN][${tenant.id}] Dispositivo ${deviceId} (${existing.deviceName}) REVOCADO. Desconectados en vivo: ${kickedNow}`);

  res.json({
    success: true,
    tenantId: tenant.id,
    device: existing,
    kickedNow,
    message: `Dispositivo ${existing.deviceName} expulsado y bloqueado permanentemente.`
  });
});

// Re-autorizar un dispositivo si fue expulsado por error
app.post('/api/devices/:deviceId/restore', verifyOwnerOrSuperAdmin, (req, res) => {
  const tenant = req.tenant;
  const deviceId = normalizeDeviceId(req.params.deviceId);
  const devicesMap = ensureTenantDevices(tenant);

  if (!devicesMap[deviceId]) {
    return res.status(404).json({ success: false, message: 'Dispositivo no encontrado.' });
  }

  devicesMap[deviceId].revoked = false;
  devicesMap[deviceId].revokedAt = null;
  devicesMap[deviceId].paused = false;
  saveDatabase(tenant);

  io.to(`tenant:${tenant.id}`).emit('devices_updated', { tenantId: tenant.id });
  console.log(`✅ [RESTAURAR][${tenant.id}] Dispositivo ${deviceId} re-autorizado.`);

  res.json({
    success: true,
    device: devicesMap[deviceId],
    message: 'Dispositivo re-autorizado correctamente.'
  });
});

// Pausar o activar temporalmente a una cajera (ej. Vacaciones / Descanso) sin anular ni borrar su enlace
app.post('/api/devices/:deviceId/pause', verifyOwnerOrSuperAdmin, (req, res) => {
  const tenant = req.tenant;
  const deviceId = normalizeDeviceId(req.params.deviceId);
  const devicesMap = ensureTenantDevices(tenant);

  if (!devicesMap[deviceId]) {
    return res.status(404).json({ success: false, message: 'Dispositivo no encontrado.' });
  }
  if (devicesMap[deviceId].revoked) {
    return res.status(400).json({ success: false, message: 'Esta cajera está anulada. Reactívala primero si volvió a laborar.' });
  }

  const paused = Boolean(req.body && req.body.paused);
  devicesMap[deviceId].paused = paused;
  devicesMap[deviceId].pausedAt = paused ? new Date().toISOString() : null;
  saveDatabase(tenant);

  const msg = paused
    ? 'Tu acceso fue pausado temporalmente por el dueño (Vacaciones / Descanso). No recibirás alertas hasta que te reactive.'
    : 'Tu acceso fue activado nuevamente por el dueño. Ya recibirás las alertas de Yape y Plin en vivo.';

  notifySingleSseDevice(tenant.id, deviceId, 'device_paused', {
    paused,
    deviceId,
    message: msg
  });

  io.to(`tenant:${tenant.id}`).emit('devices_updated', { tenantId: tenant.id });
  console.log(`${paused ? '🏖️ [PAUSADO]' : '✅ [ACTIVADO]'}[${tenant.id}] Dispositivo ${deviceId} (${devicesMap[deviceId].deviceName})`);

  res.json({
    success: true,
    device: devicesMap[deviceId],
    paused,
    message: paused
      ? `${devicesMap[deviceId].deviceName} desactivada (Vacaciones/Descanso). No recibirá notificaciones.`
      : `${devicesMap[deviceId].deviceName} activada. Ya recibirá notificaciones en vivo.`
  });
});

// Eliminar dispositivo de la lista
app.delete('/api/devices/:deviceId', verifyOwnerOrSuperAdmin, (req, res) => {
  const tenant = req.tenant;
  const deviceId = normalizeDeviceId(req.params.deviceId);
  const devicesMap = ensureTenantDevices(tenant);

  if (!devicesMap[deviceId]) {
    return res.status(404).json({ success: false, message: 'Dispositivo no encontrado.' });
  }

  disconnectAndRevokeSse(tenant.id, deviceId, 'REVOKED', 'Dispositivo eliminado por el dueño.');
  delete devicesMap[deviceId];
  saveDatabase(tenant);
  res.json({ success: true, message: 'Dispositivo eliminado de la lista.' });
});

// Rotar Clave Secreta de la tienda (expulsa a TODAS las cajeras conectadas de golpe)
app.post('/api/devices/rotate-key', verifyOwnerOrSuperAdmin, (req, res) => {
  const tenant = req.tenant;
  const customKey = req.body && typeof req.body.newApiKey === 'string' ? req.body.newApiKey.trim() : '';
  const newKey = customKey.length >= 6
    ? customKey
    : `BLASCODE_${tenant.id}_${Math.floor(100000 + Math.random() * 900000)}`;

  tenant.apiKey = newKey;
  // Marcar también todos los dispositivos cajeras actuales como revocados para limpiar historial
  const devicesMap = ensureTenantDevices(tenant);
  const nowIso = new Date().toISOString();
  for (const dev of Object.values(devicesMap)) {
    dev.revoked = true;
    dev.revokedAt = nowIso;
  }
  saveDatabase(tenant);

  const kickedNow = disconnectAndRevokeSse(
    tenant.id,
    null,
    'KEY_ROTATED',
    'El dueño rotó la clave de seguridad de la tienda. Todos los celulares anteriores han sido desconectados.'
  );

  io.to(`tenant:${tenant.id}`).emit('devices_updated', { tenantId: tenant.id });
  console.log(`🔄 [ROTAR CLAVE][${tenant.id}] Nueva clave generada. Cajeras expulsadas: ${kickedNow}`);

  res.json({
    success: true,
    tenantId: tenant.id,
    newApiKey: newKey,
    kickedNow,
    message: `Clave renovada con éxito. Se desconectaron ${kickedNow} cajeras anteriores.`
  });
});

// =========================================================================
// ENDPOINTS MULTI-NEGOCIO (VENTAS, WEBHOOK, STREAM SSE, ESTADO CAJA)
// =========================================================================

// 1. Webhook para recibir notificaciones desde el aplicativo Android (Dueño)
app.post('/api/webhook/payment', verifyWebhookTenant, (req, res) => {
  try {
    const tenant = req.tenant;
    const { wallet, amount, currency, senderName, referenceCode, rawNotification, timestamp, deviceModel } = req.body;

    if (!amount || isNaN(parseFloat(amount))) {
      return res.status(400).json({ success: false, message: 'Monto inválido' });
    }

    const numericAmount = parseFloat(amount);

    let cleanSenderName = senderName || 'No especificado';
    if ((cleanSenderName === 'Desconocido' || cleanSenderName === 'No especificado') && rawNotification) {
      const m = rawNotification.match(/(?:Confirmaci[oó]n de Pago|Te yapearon!?|Plin de)\s+([A-ZÁÉÍÓÚÑa-záéíóúñ\s\.\*]{2,45}?)\s+(?:te\s+envi[oó]|te\s+yape[oó]|por\s+S\/)/i);
      if (m && m[1]) {
        cleanSenderName = m[1].trim();
      }
    }

    // Control Anti-Duplicados aislado por negocio
    const existingPayment = tenant.payments.find(p =>
      p.wallet === (wallet || 'DESCONOCIDO') &&
      Math.abs(p.amount - numericAmount) < 0.01 &&
      p.senderName === cleanSenderName &&
      (
        (referenceCode && referenceCode !== 'NO_CODE' && referenceCode !== 'SIN_CODIGO' && p.referenceCode === referenceCode) ||
        (timestamp && p.receivedAt === timestamp)
      )
    );

    if (existingPayment) {
      console.log(`[${tenant.id}] [PAGO DUPLICADO IGNORADO] ${existingPayment.id}`);
      return res.status(200).json({
        success: true,
        duplicate: true,
        tenantId: tenant.id,
        businessName: tenant.name,
        message: 'Pago ya había sido registrado previamente',
        matchedSaleId: existingPayment.matchedSaleId,
        paymentId: existingPayment.id
      });
    }

    const paymentRecord = {
      id: `PAY-${Date.now()}`,
      tenantId: tenant.id,
      wallet: wallet || 'DESCONOCIDO',
      amount: numericAmount,
      currency: currency || 'PEN',
      senderName: cleanSenderName,
      referenceCode: referenceCode || 'SIN_CODIGO',
      rawNotification: rawNotification || '',
      receivedAt: timestamp || new Date().toISOString(),
      deviceModel: deviceModel || 'Android',
      matchedSaleId: null,
      claimedByBranch: null,
      claimedByColor: null,
      claimedByDeviceId: null,
      claimedByName: null,
      claimedAt: null
    };

    // Vincular automáticamente con venta pendiente de ESTE negocio
    const pendingSale = tenant.sales.find(
      sale => sale.status === 'PENDIENTE' && Math.abs(sale.amount - numericAmount) < 0.01
    );

    if (pendingSale) {
      pendingSale.status = 'PAGADO';
      pendingSale.walletUsed = paymentRecord.wallet;
      pendingSale.operationCode = paymentRecord.referenceCode;
      pendingSale.paidAt = new Date().toISOString();
      paymentRecord.matchedSaleId = pendingSale.id;
      console.log(`[${tenant.id}] [VINCULACIÓN EXITOSA] Venta ${pendingSale.id} <-> Pago ${paymentRecord.referenceCode}`);
    } else {
      console.log(`[${tenant.id}] [PAGO RECIBIDO] S/ ${numericAmount} de ${cleanSenderName}`);
    }

    tenant.payments.unshift(paymentRecord);
    pruneOldPayments(tenant);
    tenant.lastPaymentAt = paymentRecord.receivedAt;
    saveDatabase(tenant);

    // Emitir SOLO a la sala WebSocket de ESTE negocio
    io.to(`tenant:${tenant.id}`).emit('payment_received', {
      tenantId: tenant.id,
      payment: paymentRecord,
      updatedSale: pendingSale || null,
      cajeraActive: tenant.cajeraActive !== false,
      multiBranch: Boolean(tenant.multiBranch)
    });

    // Notificar SOLO a los celulares de Cajera conectados a ESTE negocio
    notifySseClients(tenant.id, 'payment_received', {
      tenantId: tenant.id,
      businessName: tenant.name,
      payment: paymentRecord,
      cajeraActive: tenant.cajeraActive !== false,
      multiBranch: Boolean(tenant.multiBranch)
    });

    return res.status(200).json({
      success: true,
      tenantId: tenant.id,
      businessName: tenant.name,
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

// 2. Obtener lista de ventas del negocio
app.get('/api/sales', (req, res) => {
  const tenant = resolveTenant(req, true);
  if (!tenant) return res.status(404).json({ success: false, message: 'Negocio no encontrado' });
  res.json({ success: true, tenantId: tenant.id, businessName: tenant.name, sales: tenant.sales });
});

// 3. Crear nueva venta pendiente en el negocio
app.post('/api/sales', (req, res) => {
  const tenant = resolveTenant(req, true);
  if (!tenant) return res.status(404).json({ success: false, message: 'Negocio no encontrado' });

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

  const unmatchedPayment = tenant.payments.find(
    p => !p.matchedSaleId && Math.abs(p.amount - newSale.amount) < 0.01
  );

  if (unmatchedPayment) {
    newSale.status = 'PAGADO';
    newSale.walletUsed = unmatchedPayment.wallet;
    newSale.operationCode = unmatchedPayment.referenceCode;
    newSale.paidAt = new Date().toISOString();
    unmatchedPayment.matchedSaleId = newSale.id;
  }

  tenant.sales.unshift(newSale);
  saveDatabase(tenant);
  io.to(`tenant:${tenant.id}`).emit('init_data', {
    tenantId: tenant.id,
    businessName: tenant.name,
    multiBranch: Boolean(tenant.multiBranch),
    sales: tenant.sales,
    payments: tenant.payments
  });

  res.status(201).json({ success: true, sale: newSale });
});

// 3b. Vincular manualmente un pago capturado en una venta pagada
app.post('/api/payments/:paymentId/link', (req, res) => {
  const tenant = resolveTenant(req, true);
  if (!tenant) return res.status(404).json({ success: false, message: 'Negocio no encontrado' });

  const { paymentId } = req.params;
  const payment = tenant.payments.find(p => p.id === paymentId);
  if (!payment) {
    return res.status(404).json({ success: false, message: 'Pago no encontrado' });
  }
  if (payment.matchedSaleId) {
    return res.status(400).json({ success: false, message: 'Este pago ya está vinculado' });
  }

  let targetSale = tenant.sales.find(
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
    tenant.sales.unshift(targetSale);
  }

  payment.matchedSaleId = targetSale.id;
  saveDatabase(tenant);
  io.to(`tenant:${tenant.id}`).emit('init_data', {
    tenantId: tenant.id,
    businessName: tenant.name,
    multiBranch: Boolean(tenant.multiBranch),
    sales: tenant.sales,
    payments: tenant.payments
  });

  res.json({ success: true, sale: targetSale, payment });
});

// 3c. Modo Multi-Sucursal: Reclamar / Confirmar que un pago pertenece a esta tienda (bloqueo atómico anti-doble-uso)
app.post('/api/payments/:paymentId/claim', (req, res) => {
  const tenant = resolveTenant(req, true);
  if (!tenant) return res.status(404).json({ success: false, message: 'Negocio no encontrado' });

  const superKey = (req.headers['x-super-admin-key'] || (req.query && req.query.key) || '').toString().trim();
  const isSuper = Boolean(superKey && superKey === SUPER_ADMIN_KEY);

  const tokenHeader = req.headers['x-api-key'] || req.headers['authorization'];
  const cleanToken = tokenHeader ? tokenHeader.replace('Bearer ', '').trim() : '';
  const hasApiKey = Boolean(cleanToken && cleanToken === tenant.apiKey);

  const enteredPin = ((req.body && req.body.pin) || '').toString().trim();
  const expectedPin = (tenant.adminPin || ADMIN_PIN).toString().trim();
  const hasValidPin = Boolean(enteredPin && enteredPin === expectedPin);

  if (!isSuper && !hasApiKey && !hasValidPin) {
    return res.status(401).json({ success: false, message: 'No autorizado para confirmar pagos en esta tienda.' });
  }

  if (!isSuper) {
    const license = evaluateTenantLicense(tenant);
    if (!license.valid) {
      return res.status(403).json({ success: false, licenseExpired: true, message: license.message });
    }
  }

  const deviceId = normalizeDeviceId(
    (req.body && req.body.deviceId) || req.headers['x-device-id'] || ''
  );
  const devicesMap = ensureTenantDevices(tenant);
  if (deviceId && !isSuper && !hasValidPin && devicesMap[deviceId]) {
    if (devicesMap[deviceId].revoked) {
      return res.status(403).json({ success: false, deviceRevoked: true, message: 'Este dispositivo fue anulado por el dueño.' });
    }
    if (devicesMap[deviceId].paused) {
      return res.status(403).json({ success: false, devicePaused: true, message: 'Tu acceso está pausado temporalmente.' });
    }
  }

  const { paymentId } = req.params;
  const payment = (tenant.payments || []).find(p => p.id === paymentId);
  if (!payment) {
    return res.status(404).json({ success: false, message: 'Pago no encontrado.' });
  }
  if (!isSuper && !isPaymentFromTodayPeru(payment)) {
    return res.status(403).json({
      success: false,
      dayClosed: true,
      message: '🔒 Día cerrado: solo se pueden confirmar cobros del día de hoy.'
    });
  }

  const rawBranch = (req.body && req.body.branchName) ||
    req.headers['x-device-name'] ||
    (deviceId && devicesMap[deviceId] && devicesMap[deviceId].deviceName) ||
    'Sucursal';
  const cleanBranch = String(rawBranch).trim().slice(0, 60) || 'Sucursal';
  const cleanColor = resolveBranchColor(cleanBranch, req.body && req.body.branchColor);
  const rawClaimer = (req.body && req.body.claimedByName) || cleanBranch;
  const cleanClaimerName = String(rawClaimer).trim().slice(0, 60) || cleanBranch;

  // Control atómico: si ya fue confirmado por otra sucursal, rechazar con 409 Conflict
  if (payment.claimedByBranch) {
    const sameDevice = Boolean(deviceId && payment.claimedByDeviceId && payment.claimedByDeviceId === deviceId);
    const sameBranch = !deviceId && payment.claimedByBranch.toLowerCase() === cleanBranch.toLowerCase();
    if (sameDevice || sameBranch) {
      return res.status(200).json({
        success: true,
        alreadyYours: true,
        payment,
        message: `Confirmado para ${payment.claimedByBranch}`
      });
    }
    return res.status(409).json({
      success: false,
      alreadyClaimed: true,
      claimedByBranch: payment.claimedByBranch,
      claimedByColor: payment.claimedByColor || resolveBranchColor(payment.claimedByBranch),
      claimedByDeviceId: payment.claimedByDeviceId || null,
      claimedByName: payment.claimedByName || payment.claimedByBranch,
      claimedAt: payment.claimedAt || null,
      message: `Este pago ya fue cobrado en ${payment.claimedByBranch}.`
    });
  }

  payment.claimedByBranch = cleanBranch;
  payment.claimedByColor = cleanColor;
  payment.claimedByDeviceId = deviceId || null;
  payment.claimedByName = cleanClaimerName;
  payment.claimedAt = new Date().toISOString();
  saveDatabase(tenant);

  const claimEvent = {
    tenantId: tenant.id,
    paymentId: payment.id,
    claimedByBranch: payment.claimedByBranch,
    claimedByColor: payment.claimedByColor,
    claimedByDeviceId: payment.claimedByDeviceId,
    claimedByName: payment.claimedByName,
    claimedAt: payment.claimedAt
  };

  notifySseClients(tenant.id, 'payment_claimed', claimEvent);
  io.to(`tenant:${tenant.id}`).emit('payment_claimed', claimEvent);
  console.log(`🏬 [MULTI-SUCURSAL][${tenant.id}] Pago ${payment.id} (S/ ${payment.amount}) confirmado por: ${cleanBranch}`);

  return res.status(200).json({
    success: true,
    payment,
    message: `Pago asignado a ${cleanBranch}`
  });
});

// 3d. Modo Multi-Sucursal: Reasignar pago por el Dueño (cambiar de tienda, aceptar como Dueño/Personal o dejar Pendiente)
app.post('/api/payments/:paymentId/reassign', (req, res) => {
  const tenant = resolveTenant(req, true);
  if (!tenant) return res.status(404).json({ success: false, message: 'Negocio no encontrado' });

  const superKey = (req.headers['x-super-admin-key'] || (req.query && req.query.key) || '').toString().trim();
  const isSuper = Boolean(superKey && superKey === SUPER_ADMIN_KEY);

  const tokenHeader = req.headers['x-api-key'] || req.headers['authorization'];
  const cleanToken = tokenHeader ? tokenHeader.replace('Bearer ', '').trim() : '';
  const hasApiKey = Boolean(cleanToken && cleanToken === tenant.apiKey);

  const enteredPin = ((req.body && req.body.pin) || '').toString().trim();
  const expectedPin = (tenant.adminPin || ADMIN_PIN).toString().trim();
  const hasValidPin = Boolean(enteredPin && enteredPin === expectedPin);

  if (!isSuper && !hasApiKey && !hasValidPin) {
    return res.status(401).json({
      success: false,
      message: 'No autorizado. Solo el dueño puede cambiar o asignar pagos entre tiendas.'
    });
  }

  if (!isSuper) {
    const license = evaluateTenantLicense(tenant);
    if (!license.valid) {
      return res.status(403).json({ success: false, licenseExpired: true, message: license.message });
    }
  }

  const { paymentId } = req.params;
  const payment = (tenant.payments || []).find(p => p.id === paymentId);
  if (!payment) {
    return res.status(404).json({ success: false, message: 'Pago no encontrado.' });
  }
  if (!isSuper && !isPaymentFromTodayPeru(payment)) {
    return res.status(403).json({
      success: false,
      dayClosed: true,
      message: '🔒 Día cerrado: solo se pueden modificar operaciones del día de hoy.'
    });
  }

  const mode = String((req.body && req.body.mode) || '').trim().toLowerCase();
  const rawBranch = (req.body && req.body.branchName) ? String(req.body.branchName).trim().slice(0, 60) : '';
  const targetDeviceId = normalizeDeviceId((req.body && req.body.deviceId) || '');

  if (mode === 'pending' || (!mode && !rawBranch)) {
    payment.claimedByBranch = null;
    payment.claimedByColor = null;
    payment.claimedByDeviceId = null;
    payment.claimedByName = null;
    payment.claimedAt = null;
  } else if (mode === 'owner') {
    payment.claimedByBranch = 'Dueño / Personal';
    payment.claimedByColor = '#0F172A';
    payment.claimedByDeviceId = 'OWNER';
    payment.claimedByName = 'Dueño';
    payment.claimedAt = new Date().toISOString();
  } else {
    const cleanBranch = rawBranch || 'Sucursal';
    const devicesMap = ensureTenantDevices(tenant);
    const matchedDev = targetDeviceId && devicesMap[targetDeviceId]
      ? devicesMap[targetDeviceId]
      : Object.values(devicesMap).find(d => !d.revoked && (d.deviceName || '').toLowerCase() === cleanBranch.toLowerCase());
    const chosenColor = resolveBranchColor(
      cleanBranch,
      (req.body && req.body.branchColor) || (matchedDev && matchedDev.branchColor)
    );
    payment.claimedByBranch = cleanBranch;
    payment.claimedByColor = chosenColor;
    payment.claimedByDeviceId = (matchedDev && matchedDev.deviceId) || targetDeviceId || null;
    payment.claimedByName = cleanBranch;
    payment.claimedAt = new Date().toISOString();
  }

  saveDatabase(tenant);

  const claimEvent = {
    tenantId: tenant.id,
    paymentId: payment.id,
    claimedByBranch: payment.claimedByBranch,
    claimedByColor: payment.claimedByColor,
    claimedByDeviceId: payment.claimedByDeviceId,
    claimedByName: payment.claimedByName,
    claimedAt: payment.claimedAt
  };

  notifySseClients(tenant.id, 'payment_claimed', claimEvent);
  io.to(`tenant:${tenant.id}`).emit('payment_claimed', claimEvent);
  console.log(`✏️ [REASIGNAR][${tenant.id}] Pago ${payment.id} -> ${payment.claimedByBranch || 'PENDIENTE'}`);

  const friendlyMsg = !payment.claimedByBranch
    ? 'Pago dejado como Pendiente.'
    : (payment.claimedByDeviceId === 'OWNER'
        ? 'Pago aceptado como Dueño / Personal.'
        : `Pago asignado a ${payment.claimedByBranch}.`);

  return res.status(200).json({
    success: true,
    payment,
    message: friendlyMsg
  });
});

// 3e. Modo Multi-Sucursal: Liberar reclamo (protegido por PIN del dueño o Super-Admin)
app.post('/api/payments/:paymentId/unclaim', (req, res) => {
  const tenant = resolveTenant(req, true);
  if (!tenant) return res.status(404).json({ success: false, message: 'Negocio no encontrado' });

  const superKey = (req.headers['x-super-admin-key'] || (req.query && req.query.key) || '').toString().trim();
  const isSuper = Boolean(superKey && superKey === SUPER_ADMIN_KEY);

  const enteredPin = ((req.body && req.body.pin) || '').toString().trim();
  const expectedPin = (tenant.adminPin || ADMIN_PIN).toString().trim();
  const hasValidPin = Boolean(enteredPin && enteredPin === expectedPin);

  if (!isSuper && !hasValidPin) {
    return res.status(401).json({
      success: false,
      message: 'PIN del dueño incorrecto. Solo el dueño puede liberar un pago ya asignado.'
    });
  }

  const { paymentId } = req.params;
  const payment = (tenant.payments || []).find(p => p.id === paymentId);
  if (!payment) {
    return res.status(404).json({ success: false, message: 'Pago no encontrado.' });
  }
  if (!isSuper && !isPaymentFromTodayPeru(payment)) {
    return res.status(403).json({
      success: false,
      dayClosed: true,
      message: '🔒 Día cerrado: solo se pueden confirmar cobros del día de hoy.'
    });
  }

  const prevBranch = payment.claimedByBranch;
  payment.claimedByBranch = null;
  payment.claimedByColor = null;
  payment.claimedByDeviceId = null;
  payment.claimedByName = null;
  payment.claimedAt = null;
  saveDatabase(tenant);

  const claimEvent = {
    tenantId: tenant.id,
    paymentId: payment.id,
    claimedByBranch: null,
    claimedByColor: null,
    claimedByDeviceId: null,
    claimedByName: null,
    claimedAt: null
  };

  notifySseClients(tenant.id, 'payment_claimed', claimEvent);
  io.to(`tenant:${tenant.id}`).emit('payment_claimed', claimEvent);
  console.log(`↩️ [MULTI-SUCURSAL][${tenant.id}] Pago ${payment.id} liberado (estaba en: ${prevBranch || 'ninguna'}).`);

  return res.status(200).json({
    success: true,
    payment,
    message: 'Pago liberado. Ahora puede ser confirmado por la sucursal correcta.'
  });
});

// Endpoint SSE: Stream de Pagos en Vivo AISLADO por Negocio para el APK de la Cajera
app.get('/api/payments/stream', (req, res) => {
  const explicitId = getExplicitTenantId(req);
  if (explicitId && !database.tenants[explicitId]) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*'
    });
    res.write(`event: license_status\ndata: ${JSON.stringify({
      active: false,
      reason: 'DELETED',
      message: buildDeletedAccountMessage(explicitId)
    })}\n\n`);
    res.end();
    return;
  }

  const tenant = resolveTenant(req, true);
  if (!tenant) {
    return res.status(404).json({ success: false, message: 'Negocio no encontrado' });
  }

  const deviceId = normalizeDeviceId(req.headers['x-device-id'] || (req.query && req.query.deviceId) || '');
  const deviceName = ((req.headers['x-device-name'] || (req.query && req.query.deviceName) || 'Celular Cajera') + '').trim().slice(0, 60);
  const rawBranchColor = ((req.headers['x-branch-color'] || (req.query && req.query.branchColor) || '') + '').trim();
  const branchColor = /^#[0-9A-Fa-f]{6}$/.test(rawBranchColor) ? rawBranchColor.toUpperCase() : null;
  const providedKey = ((req.headers['x-api-key'] || (req.query && req.query.apiKey) || '') + '').trim();

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
    'Access-Control-Allow-Origin': '*'
  });
  if (typeof res.flushHeaders === 'function') {
    try { res.flushHeaders(); } catch (_) {}
  }

  // 1. Si el APK v2.1+ envió apiKey y ya no coincide (clave rotada por el dueño) -> expulsar y borrar
  if (providedKey && providedKey !== tenant.apiKey) {
    console.log(`🚫 [STREAM CAJERA][${tenant.id}] Clave inválida/rotada desde ${deviceId || 'sin-id'}. Rechazando.`);
    res.write(`event: device_revoked\ndata: ${JSON.stringify({
      revoked: true,
      wipeData: true,
      reason: 'KEY_ROTATED',
      message: 'La clave de la tienda fue cambiada por el dueño. Solicita autorización nuevamente si sigues laborando.'
    })}\n\n`);
    res.end();
    return;
  }

  // 2. Si envió deviceId, verificar si este celular está expulsado/revocado
  const devicesMap = ensureTenantDevices(tenant);
  if (deviceId) {
    if (devicesMap[deviceId] && devicesMap[deviceId].revoked) {
      console.log(`🚫 [STREAM CAJERA][${tenant.id}] Intento de conexión bloqueado de dispositivo REVOCADO: ${deviceId}`);
      res.write(`event: device_revoked\ndata: ${JSON.stringify({
        revoked: true,
        wipeData: true,
        reason: 'REVOKED',
        message: 'Tu acceso fue revocado por el dueño de la tienda. Este dispositivo no tiene autorización.'
      })}\n\n`);
      res.end();
      return;
    }

    // Registrar o actualizar presencia del celular Cajera en PostgreSQL
    const nowIso = new Date().toISOString();
    const prev = devicesMap[deviceId];
    const resolvedName = deviceName || (prev && prev.deviceName) || 'Celular Cajera';
    const resolvedColor = branchColor || (prev && prev.branchColor) || resolveBranchColor(resolvedName);
    devicesMap[deviceId] = {
      deviceId,
      deviceName: resolvedName,
      branchColor: resolvedColor,
      role: 'CASHIER',
      revoked: false,
      revokedAt: null,
      paused: Boolean(prev && prev.paused),
      pausedAt: (prev && prev.pausedAt) || null,
      firstSeenAt: (prev && prev.firstSeenAt) || nowIso,
      lastSeenAt: nowIso
    };
    // Evitar guardar en disco/BD en cada reconexión rápida si ya estaba igual, salvo nueva entrada o cambio de nombre/color
    if (!prev || prev.deviceName !== devicesMap[deviceId].deviceName || prev.branchColor !== devicesMap[deviceId].branchColor) {
      saveDatabase(tenant);
    }
  }

  // Si ya había un socket anterior colgado del mismo deviceId, cerrarlo para evitar duplicados fantasma
  if (deviceId) {
    sseClients = sseClients.filter(c => {
      if (c.tenantId === tenant.id && c.deviceId === deviceId) {
        try { c.res.end(); } catch (e) {}
        return false;
      }
      return true;
    });
  }

  const clientId = `cajera-${tenant.id}-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
  const newClient = { id: clientId, tenantId: tenant.id, deviceId: deviceId || null, deviceName, res };
  sseClients.push(newClient);

  const license = evaluateTenantLicense(tenant);
  console.log(`📱 [STREAM CAJERA][${tenant.id}] Conectada ${deviceName} (${deviceId || 'legacy'}). En sala: ${getConnectedCashiersCount(tenant.id)}`);

  const currentDevice = deviceId ? devicesMap[deviceId] : null;
  const devicePaused = Boolean(currentDevice && currentDevice.paused);

  if (pruneOldPayments(tenant)) {
    saveDatabase(tenant);
  }

  res.write(`event: init\ndata: ${JSON.stringify({
    status: 'connected',
    tenantId: tenant.id,
    businessName: tenant.name,
    deviceId: deviceId || null,
    devicePaused,
    licenseValid: license.valid,
    licenseReason: license.reason,
    licenseMessage: license.message,
    cajeraActive: tenant.cajeraActive !== false,
    multiBranch: Boolean(tenant.multiBranch),
    retentionDays: PAYMENT_RETENTION_DAYS,
    ...(providedKey && providedKey === tenant.apiKey ? { adminPin: tenant.adminPin || ADMIN_PIN } : {}),
    payments: (license.valid && !devicePaused) ? tenant.payments.slice(0, 100) : []
  })}\n\n`);

  if (!license.valid) {
    res.write(`event: license_status\ndata: ${JSON.stringify({
      active: false,
      reason: license.reason,
      message: license.message
    })}\n\n`);
  }

  req.on('close', () => {
    sseClients = sseClients.filter(c => c.id !== clientId);
    console.log(`📱 [STREAM CAJERA][${tenant.id}] Desconectada ${deviceName} (${deviceId || 'legacy'}). Restantes: ${getConnectedCashiersCount(tenant.id)}`);
  });
});

// Estado de Turno / Día Libre de la Cajera (aislado por negocio)
app.get('/api/caja/status', (req, res) => {
  const tenant = resolveTenant(req, true);
  if (!tenant) return res.status(404).json({ success: false, message: 'Negocio no encontrado' });
  res.json({
    success: true,
    tenantId: tenant.id,
    cajeraActive: tenant.cajeraActive !== false
  });
});

app.post('/api/caja/status', (req, res) => {
  const tenant = resolveTenant(req, true);
  if (!tenant) return res.status(404).json({ success: false, message: 'Negocio no encontrado' });

  const { active } = req.body;
  if (typeof active === 'boolean') {
    tenant.cajeraActive = active;
    saveDatabase(tenant);

    io.to(`tenant:${tenant.id}`).emit('caja_status_changed', {
      tenantId: tenant.id,
      cajeraActive: tenant.cajeraActive
    });
    notifySseClients(tenant.id, 'caja_status_changed', {
      tenantId: tenant.id,
      cajeraActive: tenant.cajeraActive
    });

    console.log(`🔔 [${tenant.id}] Estado Cajera: ${tenant.cajeraActive ? 'ACTIVO (En Turno)' : 'DÍA LIBRE (Silenciado)'}`);
    return res.json({ success: true, tenantId: tenant.id, cajeraActive: tenant.cajeraActive });
  }
  return res.status(400).json({ success: false, message: 'Parámetro active (boolean) requerido' });
});

// 4. Obtener pagos capturados del negocio (últimos 15 días, con filtro opcional ?date=YYYY-MM-DD)
app.get('/api/payments', (req, res) => {
  const explicitId = getExplicitTenantId(req);
  if (explicitId && !database.tenants[explicitId]) {
    return res.status(403).json({
      success: false,
      licenseExpired: true,
      reason: 'DELETED',
      message: buildDeletedAccountMessage(explicitId)
    });
  }
  const tenant = resolveTenant(req, true);
  if (!tenant) return res.status(404).json({ success: false, message: 'Negocio no encontrado' });

  const license = evaluateTenantLicense(tenant);
  if (!license.valid) {
    return res.status(403).json({
      success: false,
      licenseExpired: true,
      reason: license.reason,
      tenantId: tenant.id,
      businessName: tenant.name,
      message: license.message
    });
  }

  if (pruneOldPayments(tenant)) {
    saveDatabase(tenant);
  }

  const todayPeru = getPeruDateString();
  const dateParam = ((req.query && req.query.date) || '').toString().trim();
  const allPayments = Array.isArray(tenant.payments) ? tenant.payments : [];
  const filteredPayments = (dateParam && /^\d{4}-\d{2}-\d{2}$/.test(dateParam))
    ? allPayments.filter(p => getPeruDateFromIso(p.receivedAt) === dateParam)
    : allPayments;

  const datesSet = new Set([todayPeru]);
  for (const p of allPayments) {
    const d = getPeruDateFromIso(p.receivedAt);
    if (d) datesSet.add(d);
  }
  const availableDates = Array.from(datesSet).sort().reverse();

  let yape = 0, plin = 0, yapeCount = 0, plinCount = 0;
  for (const p of filteredPayments) {
    const amt = parseFloat(p.amount) || 0;
    if ((p.wallet || '').toLowerCase().includes('plin')) {
      plin += amt;
      plinCount++;
    } else {
      yape += amt;
      yapeCount++;
    }
  }

  // Construir catálogo de sucursales/tiendas activas del negocio (dispositivos + nombres usados)
  const devicesMap = ensureTenantDevices(tenant);
  const onlineDeviceIds = new Set(
    sseClients.filter(c => c.tenantId === tenant.id && c.deviceId).map(c => c.deviceId)
  );
  const branchesMap = new Map();
  for (const d of Object.values(devicesMap)) {
    if (d.revoked) continue;
    const bName = (d.deviceName || '').trim();
    if (!bName) continue;
    const key = bName.toLowerCase();
    if (!branchesMap.has(key)) {
      branchesMap.set(key, {
        name: bName,
        color: d.branchColor || resolveBranchColor(bName),
        deviceId: d.deviceId,
        online: onlineDeviceIds.has(d.deviceId)
      });
    } else if (onlineDeviceIds.has(d.deviceId)) {
      branchesMap.get(key).online = true;
    }
  }
  for (const p of allPayments) {
    const bName = (p.claimedByBranch || '').trim();
    if (!bName || bName.toLowerCase() === 'dueño / personal') continue;
    const key = bName.toLowerCase();
    if (!branchesMap.has(key)) {
      branchesMap.set(key, {
        name: bName,
        color: p.claimedByColor || resolveBranchColor(bName),
        deviceId: p.claimedByDeviceId || '',
        online: false
      });
    }
  }
  const branches = Array.from(branchesMap.values());

  res.json({
    success: true,
    tenantId: tenant.id,
    businessName: tenant.name,
    todayPeru,
    retentionDays: PAYMENT_RETENTION_DAYS,
    dateFilter: dateParam || 'all',
    availableDates,
    summary: {
      total: Number((yape + plin).toFixed(2)),
      yape: Number(yape.toFixed(2)),
      plin: Number(plin.toFixed(2)),
      yapeCount,
      plinCount,
      count: filteredPayments.length
    },
    payments: filteredPayments,
    branches,
    cajeraActive: tenant.cajeraActive !== false,
    multiBranch: Boolean(tenant.multiBranch)
  });
});

// 5. Estado de salud del servicio e info de negocio para QR
app.get('/api/health', (req, res) => {
  const explicitId = getExplicitTenantId(req);
  if (explicitId && !database.tenants[explicitId]) {
    return res.json({
      status: 'ok',
      blascodePos: true,
      multiTenant: true,
      tenantId: explicitId,
      businessName: explicitId,
      multiBranch: false,
      licenseValid: false,
      licenseReason: 'DELETED',
      licenseMessage: buildDeletedAccountMessage(explicitId),
      systemTime: new Date().toISOString(),
      port: PORT,
      localIPs: [],
      publicTunnelUrl: null
    });
  }
  const tenant = resolveTenant(req, true);
  const license = evaluateTenantLicense(tenant);
  res.json({
    status: 'ok',
    blascodePos: true,
    multiTenant: true,
    tenantId: tenant ? tenant.id : DEFAULT_TENANT_ID,
    businessName: tenant ? tenant.name : 'BlasCode POS',
    multiBranch: Boolean(tenant && tenant.multiBranch),
    licenseValid: license.valid,
    licenseReason: license.reason,
    licenseMessage: license.message,
    systemTime: new Date().toISOString(),
    apiSecretToken: (tenant && license.valid) ? tenant.apiKey : '',
    port: PORT,
    localIPs: getLocalIPs(),
    publicTunnelUrl: publicTunnelUrl ? `${publicTunnelUrl}/api/webhook/payment` : null
  });
});

// =========================================================================
// API SUPER-ADMIN (PANEL MAESTRO DE ROBERTO BLAS)
// =========================================================================
app.post('/api/admin/login', (req, res) => {
  const { key } = req.body || {};
  if (key && key.toString().trim() === SUPER_ADMIN_KEY) {
    return res.json({ success: true, message: 'Autenticado como Super-Admin BlasCode' });
  }
  return res.status(401).json({ success: false, message: 'Clave Maestra incorrecta' });
});

app.get('/api/admin/overview', verifySuperAdmin, (req, res) => {
  const todayPeru = getPeruDateString();
  const tenantsList = Object.values(database.tenants).map(t => {
    const license = evaluateTenantLicense(t);
    const todayPayments = (t.payments || []).filter(p => {
      if (!p.receivedAt) return false;
      const pDate = new Date(new Date(p.receivedAt).getTime() - 5 * 60 * 60 * 1000).toISOString().slice(0, 10);
      return pDate === todayPeru;
    });
    const todayTotal = todayPayments.reduce((acc, p) => acc + (parseFloat(p.amount) || 0), 0);

    return {
      id: t.id,
      name: t.name,
      ownerName: t.ownerName || '',
      phone: t.phone || '',
      apiKey: t.apiKey,
      adminPin: t.adminPin || ADMIN_PIN,
      active: t.active,
      monthlyFee: Number(t.monthlyFee || 30),
      billingDay: t.billingDay || (t.expiresAt ? parseInt(t.expiresAt.split('-')[2], 10) : 1),
      graceDays: typeof t.graceDays === 'number' ? t.graceDays : 1,
      expiresAt: t.expiresAt || '',
      suspendMessage: t.suspendMessage || '',
      licenseValid: license.valid,
      licenseReason: license.reason,
      daysRemaining: license.daysRemaining,
      inGracePeriod: Boolean(license.inGracePeriod),
      expiringSoon: license.expiringSoon,
      billingHistory: Array.isArray(t.billingHistory) ? t.billingHistory.slice(0, 24) : [],
      cajeraActive: t.cajeraActive !== false,
      multiBranch: Boolean(t.multiBranch),
      connectedCashiers: getConnectedCashiersCount(t.id),
      totalPayments: (t.payments || []).length,
      todayCount: todayPayments.length,
      todayTotal: Number(todayTotal.toFixed(2)),
      lastPaymentAt: t.lastPaymentAt || null,
      createdAt: t.createdAt
    };
  });

  const mrrTotal = Number(
    tenantsList
      .filter(t => t.licenseValid)
      .reduce((acc, t) => acc + (Number(t.monthlyFee) || 0), 0)
      .toFixed(2)
  );

  res.json({
    success: true,
    serverTime: new Date().toISOString(),
    todayPeru,
    nextReceiptNo: peekNextReceiptNo(todayPeru.slice(0, 4)),
    defaultTenantId: DEFAULT_TENANT_ID,
    totalCashiersOnline: sseClients.length,
    mrrTotal,
    dbStatus: getDbStatus(),
    appRelease: database.appRelease,
    tenants: tenantsList
  });
});

app.post('/api/admin/tenants', verifySuperAdmin, (req, res) => {
  const { id, name, ownerName, phone, apiKey, adminPin, expiresAt, suspendMessage, monthlyFee, graceDays, billingDay, multiBranch } = req.body || {};

  if (!name || !name.trim()) {
    return res.status(400).json({ success: false, message: 'El nombre del negocio es obligatorio.' });
  }

  let tenantId = normalizeTenantId(id);
  if (!tenantId) {
    const prefix = name
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '')
      .slice(0, 8) || 'TIENDA';
    const nextNum = Object.keys(database.tenants).length + 1;
    tenantId = `${prefix}-${String(nextNum).padStart(2, '0')}`;
  }

  if (database.tenants[tenantId]) {
    return res.status(409).json({ success: false, message: `Ya existe un negocio con el código ${tenantId}.` });
  }

  const generatedKey = (apiKey && apiKey.trim())
    ? apiKey.trim()
    : `BLASCODE_${tenantId}_${Math.floor(1000 + Math.random() * 9000)}`;

  const todayPeru = getPeruDateString();
  const parsedBillingDay = (billingDay && !isNaN(parseInt(billingDay, 10)))
    ? Math.min(31, Math.max(1, parseInt(billingDay, 10)))
    : (expiresAt && /^\d{4}-\d{2}-\d{2}$/.test(expiresAt.trim())
        ? parseInt(expiresAt.trim().split('-')[2], 10)
        : parseInt(todayPeru.split('-')[2], 10));

  const tenant = createDefaultTenantRecord(
    tenantId,
    name.trim(),
    (ownerName || name).trim(),
    generatedKey
  );
  tenant.phone = (phone || '').trim();
  tenant.adminPin = (adminPin && adminPin.trim()) ? adminPin.trim() : ADMIN_PIN;
  tenant.monthlyFee = (monthlyFee !== undefined && !isNaN(parseFloat(monthlyFee))) ? Number(parseFloat(monthlyFee).toFixed(2)) : 30.0;
  tenant.graceDays = (graceDays !== undefined && !isNaN(parseInt(graceDays, 10))) ? Math.max(0, parseInt(graceDays, 10)) : 1;
  tenant.billingDay = parsedBillingDay;
  tenant.multiBranch = Boolean(multiBranch);
  tenant.expiresAt = (expiresAt && expiresAt.trim()) ? expiresAt.trim() : addExactCalendarMonths(todayPeru, 1, parsedBillingDay);
  if (suspendMessage && suspendMessage.trim()) {
    tenant.suspendMessage = suspendMessage.trim();
  }

  database.tenants[tenantId] = tenant;
  saveDatabase(tenant);
  console.log(`🏪 [SUPER-ADMIN] Nuevo negocio creado: ${tenantId} (${tenant.name}) | Cuota: S/ ${tenant.monthlyFee} | Vence: ${tenant.expiresAt}`);
  res.status(201).json({ success: true, tenant });
});

app.put('/api/admin/tenants/:id', verifySuperAdmin, (req, res) => {
  const tenantId = normalizeTenantId(req.params.id);
  const tenant = database.tenants[tenantId];
  if (!tenant) {
    return res.status(404).json({ success: false, message: 'Negocio no encontrado.' });
  }

  const { name, ownerName, phone, apiKey, adminPin, active, expiresAt, suspendMessage, addDays, monthlyFee, graceDays, billingDay, multiBranch } = req.body || {};

  if (typeof name === 'string' && name.trim()) tenant.name = name.trim();
  if (typeof ownerName === 'string') tenant.ownerName = ownerName.trim();
  if (typeof phone === 'string') tenant.phone = phone.trim();
  const prevAdminPin = tenant.adminPin || ADMIN_PIN;
  const prevMultiBranch = Boolean(tenant.multiBranch);
  if (typeof apiKey === 'string' && apiKey.trim()) tenant.apiKey = apiKey.trim();
  if (typeof adminPin === 'string' && adminPin.trim()) tenant.adminPin = adminPin.trim();
  if (typeof active === 'boolean') tenant.active = active;
  if (typeof multiBranch === 'boolean') tenant.multiBranch = multiBranch;
  if (monthlyFee !== undefined && !isNaN(parseFloat(monthlyFee))) tenant.monthlyFee = Number(parseFloat(monthlyFee).toFixed(2));
  if (graceDays !== undefined && !isNaN(parseInt(graceDays, 10))) tenant.graceDays = Math.max(0, parseInt(graceDays, 10));
  if (billingDay !== undefined && !isNaN(parseInt(billingDay, 10))) tenant.billingDay = Math.min(31, Math.max(1, parseInt(billingDay, 10)));
  if (typeof expiresAt === 'string' && expiresAt.trim()) tenant.expiresAt = expiresAt.trim();
  if (typeof suspendMessage === 'string') tenant.suspendMessage = suspendMessage.trim();

  // Botón rápido "+30 días" heredado (ahora suma 1 mes calendario exacto si addDays === 30)
  if (typeof addDays === 'number' && addDays > 0) {
    const todayPeru = getPeruDateString();
    const baseDateStr = (tenant.expiresAt && tenant.expiresAt >= todayPeru) ? tenant.expiresAt : todayPeru;
    if (addDays === 30) {
      tenant.expiresAt = addExactCalendarMonths(baseDateStr, 1, tenant.billingDay || parseInt(baseDateStr.split('-')[2], 10));
    } else {
      const baseDate = new Date(`${baseDateStr}T12:00:00Z`);
      baseDate.setUTCDate(baseDate.getUTCDate() + addDays);
      tenant.expiresAt = baseDate.toISOString().slice(0, 10);
    }
    tenant.active = true;
  }

  saveDatabase(tenant);

  const license = evaluateTenantLicense(tenant);
  notifySseClients(tenant.id, 'license_status', {
    active: license.valid,
    reason: license.reason,
    message: license.message,
    expiresAt: tenant.expiresAt
  });
  io.to(`tenant:${tenant.id}`).emit('license_status', {
    active: license.valid,
    reason: license.reason,
    message: license.message,
    expiresAt: tenant.expiresAt
  });

  // Si el PIN cambió, sincronizar en vivo a todos los celulares y bloquear sesiones web antiguas
  if ((tenant.adminPin || ADMIN_PIN) !== prevAdminPin) {
    notifySseClients(tenant.id, 'admin_pin_updated', { adminPin: tenant.adminPin || ADMIN_PIN });
    io.to(`tenant:${tenant.id}`).emit('pin_changed', { tenantId: tenant.id });
    console.log(`🔑 [PIN][${tenant.id}] PIN actualizado y sincronizado en vivo a dispositivos.`);
  }

  // Si cambió el modo Multi-Sucursal, notificar en vivo a celulares y Panel Web POS
  if (Boolean(tenant.multiBranch) !== prevMultiBranch) {
    notifySseClients(tenant.id, 'tenant_config_updated', {
      tenantId: tenant.id,
      multiBranch: Boolean(tenant.multiBranch)
    });
    io.to(`tenant:${tenant.id}`).emit('init_data', {
      tenantId: tenant.id,
      businessName: tenant.name,
      multiBranch: Boolean(tenant.multiBranch),
      sales: tenant.sales,
      payments: tenant.payments
    });
    console.log(`🏬 [MULTI-SUCURSAL][${tenant.id}] Modo actualizado: ${tenant.multiBranch ? 'ACTIVADO' : 'DESACTIVADO'}`);
  }

  console.log(`🔧 [SUPER-ADMIN] Negocio actualizado: ${tenant.id} | Activo: ${tenant.active} | Vence: ${tenant.expiresAt}`);
  res.json({ success: true, tenant, licenseValid: license.valid });
});

// Registrar Pago de Mensualidad (+1 Mes Calendario Exacto) y Emitir Comprobante Digital Oficial
app.post('/api/admin/tenants/:id/pay', verifySuperAdmin, (req, res) => {
  const tenantId = normalizeTenantId(req.params.id);
  const tenant = database.tenants[tenantId];
  if (!tenant) {
    return res.status(404).json({ success: false, message: 'Negocio no encontrado.' });
  }

  const { amount, method, months, note, operationRef } = req.body || {};
  const paidMonths = (months && !isNaN(parseInt(months, 10))) ? Math.max(1, parseInt(months, 10)) : 1;
  const paidAmount = (amount !== undefined && !isNaN(parseFloat(amount)))
    ? Number(parseFloat(amount).toFixed(2))
    : Number(((tenant.monthlyFee || 30) * paidMonths).toFixed(2));

  const todayPeru = getPeruDateString();
  const billingDay = tenant.billingDay || (tenant.expiresAt ? parseInt(tenant.expiresAt.split('-')[2], 10) : parseInt(todayPeru.split('-')[2], 10));
  const periodFrom = (tenant.expiresAt && tenant.expiresAt >= todayPeru) ? tenant.expiresAt : todayPeru;
  const periodTo = addExactCalendarMonths(periodFrom, paidMonths, billingDay);

  if (!Array.isArray(tenant.billingHistory)) tenant.billingHistory = [];

  // Generar correlativo persistente por año (BC-2026-0001, BC-2026-0002...) con 0 duplicados
  const year = todayPeru.slice(0, 4);
  const receiptNo = allocateNextReceiptNo(year);

  const receipt = {
    receiptNo,
    tenantId: tenant.id,
    businessName: tenant.name,
    ownerName: tenant.ownerName || tenant.name,
    amount: paidAmount,
    currency: 'PEN',
    months: paidMonths,
    method: (method || 'Yape').trim(),
    operationRef: (operationRef || '').trim(),
    note: (note || `Renovación mensual BlasCode POS (${paidMonths} mes${paidMonths > 1 ? 'es' : ''})`).trim(),
    periodFrom,
    periodTo,
    paidAt: new Date().toISOString(),
    paidDatePeru: todayPeru
  };

  tenant.billingHistory.unshift(receipt);
  tenant.expiresAt = periodTo;
  tenant.billingDay = billingDay;
  tenant.active = true;
  saveDatabase(tenant, true);

  // Reactivar en vivo a todos los celulares y PC de ese negocio
  const license = evaluateTenantLicense(tenant);
  notifySseClients(tenant.id, 'license_status', {
    active: license.valid,
    reason: license.reason,
    message: '¡Pago confirmado! Tu servicio BlasCode POS ha sido reactivado con éxito.',
    expiresAt: tenant.expiresAt
  });
  io.to(`tenant:${tenant.id}`).emit('license_status', {
    active: license.valid,
    reason: license.reason,
    message: '¡Pago confirmado! Tu servicio BlasCode POS ha sido reactivado.',
    expiresAt: tenant.expiresAt
  });

  const origin = getPublicBaseOrigin(req);
  const receiptUrl = `${origin}/comprobante/${encodeURIComponent(receiptNo)}`;
  console.log(`🧾 [COMPROBANTE][${tenant.id}] ${receiptNo} | S/ ${paidAmount.toFixed(2)} (${receipt.method}) | Nuevo vencimiento: ${periodTo}`);

  res.status(201).json({
    success: true,
    receipt,
    receiptUrl,
    nextReceiptNo: peekNextReceiptNo(year),
    tenant
  });
});

// Eliminar un comprobante de prueba y ajustar el correlativo automáticamente si era el último emitido
app.delete('/api/admin/tenants/:id/receipts/:receiptNo', verifySuperAdmin, (req, res) => {
  const tenantId = normalizeTenantId(req.params.id);
  const tenant = database.tenants[tenantId];
  if (!tenant) {
    return res.status(404).json({ success: false, message: 'Negocio no encontrado.' });
  }
  const targetNo = decodeURIComponent(req.params.receiptNo || '').trim().toUpperCase();
  const list = Array.isArray(tenant.billingHistory) ? tenant.billingHistory : [];
  const idx = list.findIndex(r => String(r.receiptNo || '').toUpperCase() === targetNo);
  if (idx === -1) {
    return res.status(404).json({ success: false, message: 'Comprobante no encontrado.' });
  }

  list.splice(idx, 1);
  tenant.billingHistory = list;

  // Si el comprobante eliminado era el último del correlativo de su año, retroceder al máximo real existente para no dejar huecos
  const m = targetNo.match(/^BC-(\d{4})-(\d+)$/i);
  let metaChanged = false;
  if (m) {
    const yr = m[1];
    const deletedNum = parseInt(m[2], 10) || 0;
    if (!database.receiptCounters || typeof database.receiptCounters !== 'object') {
      database.receiptCounters = {};
    }
    const currentCounter = parseInt(database.receiptCounters[yr], 10) || 0;
    if (deletedNum >= currentCounter) {
      database.receiptCounters[yr] = Math.max(getMaxExistingReceiptNumber(yr), Math.max(0, currentCounter - 1));
      metaChanged = true;
    }
  }

  saveDatabase(tenant, metaChanged);
  const todayYear = getPeruDateString().slice(0, 4);
  console.log(`🗑️ [COMPROBANTE][${tenant.id}] Eliminado: ${targetNo} | Próximo correlativo: ${peekNextReceiptNo(todayYear)}`);
  res.json({
    success: true,
    deleted: targetNo,
    nextReceiptNo: peekNextReceiptNo(todayYear)
  });
});

app.delete('/api/admin/tenants/:id', verifySuperAdmin, (req, res) => {
  const tenantId = normalizeTenantId(req.params.id);
  if (tenantId === DEFAULT_TENANT_ID) {
    return res.status(400).json({ success: false, message: 'No se puede eliminar el negocio principal por defecto.' });
  }
  if (!database.tenants[tenantId]) {
    return res.status(404).json({ success: false, message: 'Negocio no encontrado.' });
  }
  const deletedMsg = buildDeletedAccountMessage(tenantId);
  // Notificar bloqueo ejecutivo en vivo (SIN borrar historial local del celular) y cerrar conexiones SSE
  notifySseClients(tenantId, 'license_status', {
    active: false,
    reason: 'DELETED',
    message: deletedMsg
  });
  io.to(`tenant:${tenantId}`).emit('license_status', {
    active: false,
    reason: 'DELETED',
    message: deletedMsg
  });
  sseClients = sseClients.filter(client => {
    if (client.tenantId === tenantId) {
      try { client.res.end(); } catch (e) {}
      return false;
    }
    return true;
  });
  delete database.tenants[tenantId];
  deleteTenantFromDb(tenantId);
  saveDatabase();
  console.log(`🗑️ [SUPER-ADMIN] Negocio dado de baja: ${tenantId}`);
  res.json({ success: true, message: `Negocio ${tenantId} eliminado correctamente.` });
});

// Actualizar metadatos de versión OTA del APK desde el Panel Super-Admin
app.put('/api/admin/app-release', verifySuperAdmin, (req, res) => {
  const { versionCode, versionName, apkUrl, notes, mandatory } = req.body || {};
  if (!database.appRelease) database.appRelease = {};

  if (versionCode !== undefined && !isNaN(parseInt(versionCode, 10))) {
    database.appRelease.versionCode = parseInt(versionCode, 10);
  }
  if (typeof versionName === 'string' && versionName.trim()) {
    database.appRelease.versionName = versionName.trim();
  }
  if (typeof apkUrl === 'string' && apkUrl.trim()) {
    database.appRelease.apkUrl = apkUrl.trim();
  }
  if (typeof notes === 'string') {
    database.appRelease.notes = notes.trim();
  }
  if (typeof mandatory === 'boolean') {
    database.appRelease.mandatory = mandatory;
  }
  database.appRelease.updatedAt = new Date().toISOString();
  saveDatabase(null, true);

  console.log(`🚀 [OTA] Nueva versión publicada: v${database.appRelease.versionName} (code ${database.appRelease.versionCode})`);
  res.json({ success: true, appRelease: database.appRelease });
});

// =========================================================================
// GENERADOR DE KIT PC POR CLIENTE (DESCARGAS 1-CLIC DESDE /ADMIN)
// =========================================================================
function getPublicBaseOrigin(req) {
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').toString().split(',')[0].trim();
  const host = req.get('host') || 'blascode-backend.onrender.com';
  return `${proto}://${host}`;
}

function safeWinName(str) {
  return String(str || 'BlasCode')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9 _-]/g, '')
    .trim()
    .slice(0, 40) || 'BlasCode';
}

function buildClientAccessTxt(tenant, origin) {
  const panelUrl = `${origin}/?tenant=${encodeURIComponent(tenant.id)}`;
  const webhookUrl = `${origin}/api/webhook/payment`;
  const apkUrl = `${origin}/descargar-apk`;
  return [
    '================================================================================',
    `   FICHA DE ACCESOS Y CONFIGURACION — ${tenant.name.toUpperCase()}`,
    '   Sistema BlasCode POS & Alertas Yape / Plin en Tiempo Real',
    '================================================================================',
    '',
    `Negocio            : ${tenant.name}`,
    `Dueno / Titular    : ${tenant.ownerName || tenant.name}`,
    `Codigo de Negocio  : ${tenant.id}`,
    `Licencia vigente   : ${tenant.expiresAt || 'Activa'}`,
    '',
    '--------------------------------------------------------------------------------',
    '1. ACCESOS EN LA NUBE (24/7)',
    '--------------------------------------------------------------------------------',
    `* Panel Web POS (abrir en PC o celular):`,
    `  ${panelUrl}`,
    '',
    `* Descargar Aplicativo Android (APK Oficial):`,
    `  ${apkUrl}`,
    '',
    `* URL Remota 4G/5G (para el APK):`,
    `  ${webhookUrl}`,
    '',
    `* Clave Secreta (X-Api-Key):`,
    `  ${tenant.apiKey}`,
    '',
    `* PIN de Administrador del APK:`,
    `  ${tenant.adminPin || ADMIN_PIN}`,
    '',
    '--------------------------------------------------------------------------------',
    '2. PASOS RAPIDOS EN LOS CELULARES',
    '--------------------------------------------------------------------------------',
    '1) Instalar Lector-Yape-Plin-POS.apk en el celular del Dueno y de la Cajera.',
    `2) En Modo Dueno -> Desbloquear (PIN ${tenant.adminPin || ADMIN_PIN}) -> colocar:`,
    `   - Codigo de Negocio : ${tenant.id}`,
    `   - URL Remota        : ${webhookUrl}`,
    `   - Clave Secreta     : ${tenant.apiKey}`,
    '   (O simplemente escanear el Codigo QR del Panel Web POS).',
    '3) En el celular de la Cajera -> elegir Modo Cajera y colocar su nombre/turno.',
    '',
    '--------------------------------------------------------------------------------',
    'SOPORTE TECNICO OFICIAL — BLASCODE PERU',
    'Roberto Blas | WhatsApp: +51 940 787 433',
    '================================================================================',
    ''
  ].join('\r\n');
}

// 1. Descargar Ficha de Accesos (.txt) a medida del cliente
app.get('/api/admin/tenants/:id/download/access-txt', verifySuperAdmin, (req, res) => {
  const tenant = database.tenants[normalizeTenantId(req.params.id)];
  if (!tenant) return res.status(404).send('Negocio no encontrado');
  const origin = getPublicBaseOrigin(req);
  const content = buildClientAccessTxt(tenant, origin);
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="ACCESOS_${tenant.id}.txt"`);
  res.send(content);
});

// 2. Descargar Instalador 1-Clic de App de Escritorio POS (.bat sin Node ni Firewall)
app.get('/api/admin/tenants/:id/download/pos-app', verifySuperAdmin, (req, res) => {
  const tenant = database.tenants[normalizeTenantId(req.params.id)];
  if (!tenant) return res.status(404).send('Negocio no encontrado');
  const origin = getPublicBaseOrigin(req);
  const panelUrl = `${origin}/?tenant=${encodeURIComponent(tenant.id)}`;
  const winBiz = safeWinName(tenant.name);
  const accessTxtB64 = Buffer.from(buildClientAccessTxt(tenant, origin), 'utf-8').toString('base64');

  const bat = [
    '@echo off',
    `title Instalador BlasCode POS — ${winBiz}`,
    'color 0B',
    'echo ====================================================================',
    `echo   INSTALADOR RAPIDO BLASCODE POS — ${winBiz.toUpperCase()} (${tenant.id})`,
    'echo ====================================================================',
    'echo.',
    'echo [1/2] Creando acceso directo de App de Escritorio en tu Escritorio...',
    `powershell -NoProfile -ExecutionPolicy Bypass -Command "` +
      `$desktop = [Environment]::GetFolderPath('Desktop'); ` +
      `$url = '${panelUrl}'; ` +
      `$edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'; ` +
      `$edge64 = 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'; ` +
      `$chrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'; ` +
      `$browser = if (Test-Path $chrome) { $chrome } elseif (Test-Path $edge) { $edge } elseif (Test-Path $edge64) { $edge64 } else { '' }; ` +
      `$ws = New-Object -ComObject WScript.Shell; ` +
      `$lnk = $ws.CreateShortcut((Join-Path $desktop 'BlasCode POS - ${winBiz}.lnk')); ` +
      `if ($browser -ne '') { $lnk.TargetPath = $browser; $lnk.Arguments = '--app=' + $url; $lnk.IconLocation = $browser + ',0'; } else { $lnk.TargetPath = $url; }; ` +
      `$lnk.Description = 'Panel POS Yape y Plin — ${winBiz}'; ` +
      `$lnk.Save(); ` +
      `[System.IO.File]::WriteAllBytes((Join-Path $desktop 'ACCESOS_${tenant.id}.txt'), [Convert]::FromBase64String('${accessTxtB64}'));"`,
    'echo [2/2] Abriendo Panel POS de tu negocio...',
    `if exist "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" ( start "" "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --app=${panelUrl} ) else if exist "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe" ( start "" "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe" --app=${panelUrl} ) else ( start "" "${panelUrl}" )`,
    'echo.',
    'echo ====================================================================',
    `echo   LISTO! Se creo en tu Escritorio:`,
    `echo   - BlasCode POS - ${winBiz} (acceso directo en modo App)`,
    `echo   - ACCESOS_${tenant.id}.txt (resumen de claves)`,
    'echo ====================================================================',
    'pause',
    ''
  ].join('\r\n');

  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="INSTALAR_POS_${tenant.id}.bat"`);
  res.send(bat);
});

// 3. Descargar Conector Automatico para MarketSYS.exe (Puente Nube -> localhost:3000 sin Firewall ni Cloudflare)
app.get('/api/admin/tenants/:id/download/marketsys-bridge', verifySuperAdmin, (req, res) => {
  const tenant = database.tenants[normalizeTenantId(req.params.id)];
  if (!tenant) return res.status(404).send('Negocio no encontrado');
  const origin = getPublicBaseOrigin(req);
  const winBiz = safeWinName(tenant.name);

  // Mini puente Node.js SIN dependencias externas (solo http/https nativo) que enlaza Render -> localhost:3000 para MarketSYS.exe
  const bridgeJs = `// Conector Local BlasCode POS (Nube -> localhost:3000 para MarketSYS.exe)
// Negocio: ${tenant.name} (${tenant.id})
const http = require('http');
const https = require('https');

const CLOUD_ORIGIN = ${JSON.stringify(origin)};
const TENANT_ID = ${JSON.stringify(tenant.id)};
const API_KEY = ${JSON.stringify(tenant.apiKey)};
const LOCAL_PORT = 3000;

let state = { licenseValid: true, sales: [], payments: [], cajeraActive: true };

function fetchCloud(path, method = 'GET', bodyObj = null) {
  return new Promise((resolve) => {
    const fullUrl = new URL(path, CLOUD_ORIGIN);
    const lib = fullUrl.protocol === 'https:' ? https : http;
    const payload = bodyObj ? JSON.stringify(bodyObj) : null;
    const req = lib.request(fullUrl, {
      method,
      headers: {
        'X-Tenant-Id': TENANT_ID,
        'X-Api-Key': API_KEY,
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {})
      }
    }, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(data) }); }
        catch (e) { resolve({ status: res.statusCode, json: { success: false } }); }
      });
    });
    req.on('error', () => resolve({ status: 503, json: { success: false } }));
    if (payload) req.write(payload);
    req.end();
  });
}

async function syncAllFromCloud() {
  const [pRes, sRes] = await Promise.all([
    fetchCloud('/api/payments?tenant=' + encodeURIComponent(TENANT_ID)),
    fetchCloud('/api/sales?tenant=' + encodeURIComponent(TENANT_ID))
  ]);
  if (pRes.status === 200 && pRes.json.payments) state.payments = pRes.json.payments;
  if (sRes.status === 200 && sRes.json.sales) state.sales = sRes.json.sales;
}

function connectCloudStream() {
  const streamUrl = new URL('/api/payments/stream?tenant=' + encodeURIComponent(TENANT_ID) + '&apiKey=' + encodeURIComponent(API_KEY) + '&deviceId=PC-MARKETSYS-' + encodeURIComponent(TENANT_ID) + '&deviceName=' + encodeURIComponent('PC MarketSYS ' + TENANT_ID), CLOUD_ORIGIN);
  const lib = streamUrl.protocol === 'https:' ? https : http;
  console.log('[CONECTOR] Conectando con Nube BlasCode:', CLOUD_ORIGIN, 'Negocio:', TENANT_ID);
  const req = lib.get(streamUrl, { headers: { Accept: 'text/event-stream', 'X-Tenant-Id': TENANT_ID, 'X-Api-Key': API_KEY } }, res => {
    let buffer = '';
    let currentEvent = null;
    res.on('data', chunk => {
      buffer += chunk.toString();
      const lines = buffer.split(/\\r?\\n/);
      buffer = lines.pop();
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith('event:')) currentEvent = trimmed.slice(6).trim();
        else if (trimmed.startsWith('data:')) {
          try {
            const data = JSON.parse(trimmed.slice(5).trim());
            if (currentEvent === 'init') {
              state.licenseValid = data.licenseValid !== false;
              if (Array.isArray(data.payments)) state.payments = data.payments;
              syncAllFromCloud();
            } else if (currentEvent === 'license_status') {
              state.licenseValid = data.active !== false;
            } else if (currentEvent === 'device_revoked') {
              state.licenseValid = false;
              state.payments = [];
              state.sales = [];
            } else if (currentEvent === 'payment_received' && state.licenseValid && data.payment) {
              state.payments.unshift(data.payment);
              if (state.payments.length > 200) state.payments.pop();
              syncAllFromCloud();
            }
          } catch (e) {}
          currentEvent = null;
        }
      }
    });
    res.on('end', () => setTimeout(connectCloudStream, 4000));
  });
  req.on('error', () => setTimeout(connectCloudStream, 5000));
}

const localServer = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  if (!state.licenseValid && !req.url.startsWith('/api/health')) {
    res.writeHead(403);
    return res.end(JSON.stringify({ success: false, licenseExpired: true, message: 'Licencia BlasCode POS suspendida o vencida.' }));
  }

  if (req.url.startsWith('/api/health')) {
    return res.end(JSON.stringify({ status: 'ok', blascodePos: true, bridgeMode: true, tenantId: TENANT_ID, licenseValid: state.licenseValid, port: LOCAL_PORT }));
  }
  if (req.url.startsWith('/api/payments') && req.method === 'GET') {
    return res.end(JSON.stringify({ success: true, tenantId: TENANT_ID, payments: state.payments }));
  }
  if (req.url.startsWith('/api/sales') && req.method === 'GET') {
    return res.end(JSON.stringify({ success: true, tenantId: TENANT_ID, sales: state.sales }));
  }
  if (req.url.startsWith('/api/sales') && req.method === 'POST') {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', async () => {
      try {
        const fwd = await fetchCloud('/api/sales?tenant=' + encodeURIComponent(TENANT_ID), 'POST', JSON.parse(body || '{}'));
        await syncAllFromCloud();
        res.writeHead(fwd.status);
        res.end(JSON.stringify(fwd.json));
      } catch (e) {
        res.writeHead(400);
        res.end(JSON.stringify({ success: false }));
      }
    });
    return;
  }
  res.writeHead(200);
  res.end(JSON.stringify({ success: true, service: 'BlasCode MarketSYS Bridge', tenantId: TENANT_ID }));
});

localServer.listen(LOCAL_PORT, '127.0.0.1', () => {
  console.log('Conector MarketSYS activo en http://localhost:' + LOCAL_PORT + ' -> ' + TENANT_ID);
  connectCloudStream();
});
`;

  const bridgeB64 = Buffer.from(bridgeJs, 'utf-8').toString('base64');
  const dirName = `C:\\BlasCode_Conector_${tenant.id}`;

  const bat = [
    '@echo off',
    `title Instalador Conector MarketSYS — ${winBiz}`,
    'color 0A',
    'echo ====================================================================',
    `echo   CONECTOR NUBE -> MarketSYS.exe (${winBiz} - ${tenant.id})`,
    'echo ====================================================================',
    'echo.',
    'where node >nul 2>&1',
    'if errorlevel 1 (',
    '  echo [ERROR] Node.js no esta instalado en esta PC.',
    '  echo Instala primero node-v26.13.0-x64.msi o descargalo de https://nodejs.org',
    '  pause',
    '  exit /b 1',
    ')',
    `if not exist "${dirName}" mkdir "${dirName}"`,
    'echo [1/3] Instalando puente sincronizador en la nube (cero Firewall, cero Cloudflare)...',
    `powershell -NoProfile -ExecutionPolicy Bypass -Command "[System.IO.File]::WriteAllBytes('${dirName}\\puente_nube.js', [Convert]::FromBase64String('${bridgeB64}'))"`,
    'echo [2/3] Configurando arranque automatico silencioso al encender Windows...',
    `> "${dirName}\\INICIAR_CONECTOR_SILENCIOSO.vbs" echo Set WshShell = CreateObject("WScript.Shell")`,
    `>> "${dirName}\\INICIAR_CONECTOR_SILENCIOSO.vbs" echo WshShell.Run "cmd /c node ""${dirName}\\puente_nube.js""", 0, False`,
    `copy /Y "${dirName}\\INICIAR_CONECTOR_SILENCIOSO.vbs" "%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\BlasCode_Conector_${tenant.id}.vbs" >nul`,
    'echo [3/3] Iniciando conector en segundo plano ahora mismo...',
    'taskkill /F /IM node.exe >nul 2>&1',
    `wscript "${dirName}\\INICIAR_CONECTOR_SILENCIOSO.vbs"`,
    'echo.',
    'echo ====================================================================',
    `echo   CONECTOR ACTIVO 24/7 PARA ${winBiz.toUpperCase()} (${tenant.id})`,
    'echo   MarketSYS.exe ya recibe los pagos de Yape/Plin desde la nube en',
    'echo   http://localhost:3000 sin abrir puertos ni usar Cloudflare.',
    'echo ====================================================================',
    'pause',
    ''
  ].join('\r\n');

  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="INSTALAR_CONECTOR_MARKETSYS_${tenant.id}.bat"`);
  res.send(bat);
});

// 5b. Baliza UDP de Autodescubrimiento en Red Local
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

// 6. Descargar directamente el APK desde el navegador web o desde el Auto-Actualizador OTA (sin caché)
app.get('/descargar-apk', (req, res) => {
  const apkPath = resolvePublicFile('Lector-Yape-Plin-POS.apk');
  if (fs.existsSync(apkPath)) {
    const stat = fs.statSync(apkPath);
    console.log(`📦 [APK] Sirviendo ${apkPath} (${(stat.size / (1024 * 1024)).toFixed(2)} MB)`);
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.download(apkPath, 'Lector-Yape-Plin-POS.apk');
  } else {
    res.status(404).send('El archivo APK aún no se encuentra disponible.');
  }
});

// Endpoint para Limpiar Pantalla / Cierre de Turno Protegido con PIN (aislado por negocio)
app.post('/api/reset', (req, res) => {
  const tenant = resolveTenant(req, true);
  if (!tenant) return res.status(404).json({ success: false, message: 'Negocio no encontrado' });

  const { mode, pin } = req.body || {};
  const expectedPin = tenant.adminPin || ADMIN_PIN;

  if (!pin || pin.toString().trim() !== expectedPin) {
    return res.status(401).json({
      success: false,
      message: 'PIN de seguridad incorrecto. No autorizado para borrar ventas.'
    });
  }

  if (mode === 'paid_only') {
    tenant.sales = tenant.sales.filter(s => s.status !== 'PAGADO');
  } else {
    tenant.sales = [];
    tenant.payments = [];
  }
  saveDatabase(tenant);
  io.to(`tenant:${tenant.id}`).emit('init_data', {
    tenantId: tenant.id,
    businessName: tenant.name,
    multiBranch: Boolean(tenant.multiBranch),
    sales: tenant.sales,
    payments: tenant.payments
  });
  console.log(`🧹 [RESET][${tenant.id}] Pantalla reiniciada con PIN correcto (Modo: ${mode || 'all'}).`);
  res.json({ success: true, message: 'Pantalla reiniciada correctamente' });
});

// WebSockets Connection Event (Aislado por sala de negocio)
io.on('connection', (socket) => {
  const rawTenant = socket.handshake.query && socket.handshake.query.tenant;
  const cleanId = normalizeTenantId(rawTenant);
  if (cleanId && !database.tenants[cleanId]) {
    socket.emit('license_status', {
      active: false,
      reason: 'DELETED',
      message: buildDeletedAccountMessage(cleanId)
    });
    return;
  }

  const tenant = (cleanId && database.tenants[cleanId])
    ? database.tenants[cleanId]
    : (database.tenants[DEFAULT_TENANT_ID] || Object.values(database.tenants)[0]);

  if (!tenant) {
    socket.disconnect();
    return;
  }

  socket.join(`tenant:${tenant.id}`);
  console.log(`[WEBSOCKET][${tenant.id}] Panel web conectado: ${socket.id}`);

  const license = evaluateTenantLicense(tenant);
  if (!license.valid) {
    socket.emit('license_status', {
      active: false,
      reason: license.reason,
      message: license.message,
      expiresAt: tenant.expiresAt
    });
    return;
  }

  socket.emit('init_data', {
    tenantId: tenant.id,
    businessName: tenant.name,
    multiBranch: Boolean(tenant.multiBranch),
    sales: tenant.sales,
    payments: tenant.payments
  });

  if (publicTunnelUrl) {
    socket.emit('tunnel_ready', `${publicTunnelUrl}/api/webhook/payment`);
  }

  socket.on('disconnect', () => {
    console.log(`[WEBSOCKET][${tenant.id}] Panel web desconectado: ${socket.id}`);
  });
});

(async () => {
  await initCloudDb(database);

  server.listen(PORT, async () => {
    const dbInfo = getDbStatus();
    console.log(`=======================================================`);
    console.log(`🚀 BlasCode POS Multi-Negocio v2.0 iniciado`);
    console.log(`📍 Panel POS Local: http://localhost:${PORT}`);
    console.log(`👑 Panel Super-Admin: http://localhost:${PORT}/admin`);
    console.log(`💾 Base de Datos: ${dbInfo.mode === 'postgresql' && dbInfo.connected ? 'PostgreSQL Nube (Persistente)' : 'Archivo Local (database.json)'}`);
    console.log(`🏪 Negocios activos: ${Object.keys(database.tenants).join(', ')}`);
    console.log(`=======================================================`);

    startUdpDiscoveryBeacon();
    startCloudflareTunnel();
  });
})();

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
    console.log('⚠️ cloudflared.exe no encontrado (normal en nube Render).');
    return;
  }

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
