const { Pool } = require('pg');

let pool = null;
let dbConnected = false;
let dbError = null;

function isCloudDbConfigured() {
  return Boolean(process.env.DATABASE_URL && process.env.DATABASE_URL.trim().length > 10);
}

function getDbStatus() {
  return {
    mode: isCloudDbConfigured() ? 'postgresql' : 'local_json',
    connected: isCloudDbConfigured() ? dbConnected : true,
    error: dbError
  };
}

async function initCloudDb(database) {
  if (!isCloudDbConfigured()) {
    console.log('💾 Base de datos: Modo archivo local (database.json). Agrega DATABASE_URL en Render para activar PostgreSQL en la nube.');
    return false;
  }

  try {
    pool = new Pool({
      connectionString: process.env.DATABASE_URL.trim(),
      ssl: { rejectUnauthorized: false },
      max: 6,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 15000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10000
    });

    // Blindaje crítico para Neon Serverless: nunca tumbar el servidor si Neon cierra una conexión inactiva
    pool.on('error', (err) => {
      console.warn('⚠️ [PostgreSQL Pool] Reconexión automática de socket inactivo:', err && err.message ? err.message : err);
    });

    await pool.query(`
      CREATE TABLE IF NOT EXISTS blascode_tenants (
        id TEXT PRIMARY KEY,
        data JSONB NOT NULL,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS blascode_meta (
        key TEXT PRIMARY KEY,
        data JSONB NOT NULL,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    const tenantsRes = await pool.query('SELECT id, data FROM blascode_tenants');
    if (tenantsRes.rows.length > 0) {
      database.tenants = {};
      for (const row of tenantsRes.rows) {
        database.tenants[row.id] = row.data;
      }
      console.log(`🐘 PostgreSQL Nube conectado: ${tenantsRes.rows.length} negocios cargados (${Object.keys(database.tenants).join(', ')}).`);
    } else {
      // Primera vez en base de datos vacía -> sembrar los negocios iniciales automáticamente
      for (const tenant of Object.values(database.tenants)) {
        await persistTenant(tenant);
      }
      console.log(`🐘 PostgreSQL Nube inicializado y sembrado con ${Object.keys(database.tenants).length} negocios.`);
    }

    const metaRes = await pool.query("SELECT key, data FROM blascode_meta WHERE key IN ('appRelease', 'receiptCounters')");
    const metaMap = {};
    for (const row of metaRes.rows) {
      metaMap[row.key] = row.data;
    }
    if (metaMap.appRelease) {
      database.appRelease = metaMap.appRelease;
    } else if (database.appRelease) {
      await persistMeta('appRelease', database.appRelease);
    }

    if (metaMap.receiptCounters && typeof metaMap.receiptCounters === 'object') {
      database.receiptCounters = metaMap.receiptCounters;
    } else {
      database.receiptCounters = database.receiptCounters || {};
      // Sincronizar contador inicial con el máximo existente en todos los negocios
      for (const t of Object.values(database.tenants || {})) {
        for (const r of (Array.isArray(t.billingHistory) ? t.billingHistory : [])) {
          const m = String(r.receiptNo || '').match(/^BC-(\d{4})-(\d+)$/i);
          if (m) {
            const yr = m[1];
            const num = parseInt(m[2], 10) || 0;
            if (num > (database.receiptCounters[yr] || 0)) {
              database.receiptCounters[yr] = num;
            }
          }
        }
      }
      await persistMeta('receiptCounters', database.receiptCounters);
    }

    dbConnected = true;
    dbError = null;
    return true;
  } catch (err) {
    dbConnected = false;
    dbError = err.message;
    console.error('❌ Error conectando a PostgreSQL Nube (usando respaldo local temporal):', err.message);
    return false;
  }
}

async function persistTenant(tenant) {
  if (!pool || !tenant || !tenant.id) return;
  try {
    await pool.query(
      `INSERT INTO blascode_tenants (id, data, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
      [tenant.id, JSON.stringify(tenant)]
    );
  } catch (err) {
    console.error(`❌ Error guardando negocio ${tenant.id} en PostgreSQL:`, err.message);
  }
}

async function deleteTenantFromDb(tenantId) {
  if (!pool || !tenantId) return;
  try {
    await pool.query('DELETE FROM blascode_tenants WHERE id = $1', [tenantId]);
  } catch (err) {
    console.error(`❌ Error eliminando negocio ${tenantId} en PostgreSQL:`, err.message);
  }
}

async function persistMeta(key, value) {
  if (!pool || !key) return;
  try {
    await pool.query(
      `INSERT INTO blascode_meta (key, data, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
      [key, JSON.stringify(value)]
    );
  } catch (err) {
    console.error(`❌ Error guardando meta ${key} en PostgreSQL:`, err.message);
  }
}

module.exports = {
  initCloudDb,
  persistTenant,
  deleteTenantFromDb,
  persistMeta,
  getDbStatus
};
