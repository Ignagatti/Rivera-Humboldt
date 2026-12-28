const { Pool } = require('pg');
const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const connectionString = process.env.DATABASE_URL;
const useLocalDb = process.env.LOCAL_DB === '1' || (!connectionString && !process.env.VERCEL);
const localDbPath = process.env.LOCAL_DB_PATH || path.join(__dirname, 'data', 'pgdata');

function createPGlitePool(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const { PGlite } = require('@electric-sql/pglite');
  const pg = new PGlite(dataDir);

  // Cola secuencial (mutex) para que transacciones BEGIN/COMMIT concurrentes nunca se mezclen
  let lockChain = Promise.resolve();
  const acquireLock = () => {
    let release;
    const next = new Promise(resolve => { release = resolve; });
    const prev = lockChain;
    lockChain = lockChain.then(() => next);
    return prev.then(() => release);
  };

  return {
    async query(sql, params) {
      const release = await acquireLock();
      try {
        await pg.waitReady;
        return await pg.query(sql, params);
      } finally {
        release();
      }
    },
    async connect() {
      const release = await acquireLock();
      let released = false;
      await pg.waitReady;
      return {
        query: (sql, params) => pg.query(sql, params),
        release: () => {
          if (!released) {
            released = true;
            release();
          }
        }
      };
    },
    on() {},
    async end() {
      await pg.close();
    }
  };
}

let pool;
if (useLocalDb) {
  console.log(`Modo RED LOCAL (Offline): usando PostgreSQL embebido en ${localDbPath}`);
  pool = createPGlitePool(localDbPath);
} else {
  if (!connectionString) {
    console.warn('ADVERTENCIA: DATABASE_URL no está definida en .env.');
  }
  pool = new Pool({
    connectionString: connectionString || undefined,
    ssl: connectionString ? { rejectUnauthorized: false } : false
  });
  pool.on('error', (err) => {
    console.error('Error imprevisto en el cliente de PostgreSQL:', err);
  });
}

// Catálogo oficial de pizzas del local
const officialPizzas = [
  { id: 'pz_libre', name: 'Pizza libre', price: 16000, desc: 'Por persona' },
  { id: 'pz_muz', name: 'Muzzarella', price: 15000, desc: 'Salsa casera, muzzarella, y orégano' },
  { id: 'pz_ceb', name: 'Cebolla', price: 16000, desc: 'Cebolla' },
  { id: 'pz_prov', name: 'Provenzal', price: 16000, desc: 'Ajo y perejil' },
  { id: 'pz_marg', name: 'Margarita', price: 16000, desc: 'Huevo rallado y oregano' },
  { id: 'pz_esp', name: 'Especial', price: 17000, desc: 'Jamón cocido y huevo' },
  { id: 'pz_nap', name: 'Napolitana', price: 17000, desc: 'Rodajas de tomate, provenzal y queso sardo' },
  { id: 'pz_cal', name: 'Calabresa', price: 17000, desc: 'Rodajas de salame' },
  { id: 'pz_ruc', name: 'Rucula', price: 17000, desc: 'Rucula y queso sardo' },
  { id: 'pz_anc', name: 'Anchoa', price: 18000, desc: 'Anchoas y orégano' },
  { id: 'pz_roq', name: 'Roquefort', price: 18000, desc: 'Roquefort' },
  { id: 'pz_3q', name: '3 Quesos', price: 18000, desc: 'Roquefort y sardo' }
];

// Inicialización de tablas y estado limpio para el local
async function initDatabase() {
  if (!useLocalDb && !connectionString) return;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Tabla de Configuración general (Propinas, estados)
    await client.query(`
      CREATE TABLE IF NOT EXISTS pos_config (
        key VARCHAR(100) PRIMARY KEY,
        value JSONB NOT NULL
      );
    `);

    // 2. Tabla de Personal
    await client.query(`
      CREATE TABLE IF NOT EXISTS pos_staff (
        id VARCHAR(50) PRIMARY KEY,
        name VARCHAR(150) NOT NULL,
        role VARCHAR(50) NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // 3. Categorías de la Carta
    await client.query(`
      CREATE TABLE IF NOT EXISTS pos_categories (
        id VARCHAR(50) PRIMARY KEY,
        name VARCHAR(150) NOT NULL,
        icon VARCHAR(80) NOT NULL,
        sort_order INT DEFAULT 0,
        available_days JSONB DEFAULT '[0,1,2,3,4,5,6]'::jsonb,
        is_active BOOLEAN DEFAULT TRUE
      );
    `);

    // Migraciones seguras para columnas de disponibilidad por día en bases existentes
    await client.query(`
      ALTER TABLE pos_categories
      ADD COLUMN IF NOT EXISTS available_days JSONB DEFAULT '[0,1,2,3,4,5,6]'::jsonb;
    `);
    await client.query(`
      ALTER TABLE pos_categories
      ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE;
    `);

    // 4. Platos y Bebidas
    await client.query(`
      CREATE TABLE IF NOT EXISTS pos_menu_items (
        id VARCHAR(50) PRIMARY KEY,
        category_id VARCHAR(50) NOT NULL,
        name VARCHAR(150) NOT NULL,
        price NUMERIC(12, 2) NOT NULL,
        description TEXT DEFAULT '',
        is_available BOOLEAN DEFAULT TRUE,
        available_days JSONB DEFAULT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    await client.query(`
      ALTER TABLE pos_menu_items
      ADD COLUMN IF NOT EXISTS available_days JSONB DEFAULT NULL;
    `);

    // Subcategoría (ej: Cervezas, Gaseosas, Vinos) y cobro por persona (Parrilla libre, etc.)
    await client.query(`
      ALTER TABLE pos_menu_items
      ADD COLUMN IF NOT EXISTS subcategory VARCHAR(80) DEFAULT '';
    `);
    await client.query(`
      ALTER TABLE pos_menu_items
      ADD COLUMN IF NOT EXISTS per_person BOOLEAN DEFAULT FALSE;
    `);
    await client.query(`
      ALTER TABLE pos_menu_items
      ADD COLUMN IF NOT EXISTS half_price NUMERIC(10, 2);
    `);

    // 5. Pedidos activos en mesas del salón
    await client.query(`
      CREATE TABLE IF NOT EXISTS pos_table_orders (
        table_name VARCHAR(50) PRIMARY KEY,
        items JSONB DEFAULT '[]'::jsonb,
        note TEXT DEFAULT '',
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // 6. Comandas de cocina
    await client.query(`
      CREATE TABLE IF NOT EXISTS pos_kitchen_orders (
        id VARCHAR(50) PRIMARY KEY,
        table_name VARCHAR(50) NOT NULL,
        waiter_name VARCHAR(150) NOT NULL,
        time VARCHAR(20) NOT NULL,
        status VARCHAR(30) DEFAULT 'pending',
        printed BOOLEAN DEFAULT FALSE,
        items JSONB NOT NULL,
        total NUMERIC(12, 2) NOT NULL,
        note TEXT DEFAULT '',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // 7. Registro de pagos y mesas cobradas
    await client.query(`
      CREATE TABLE IF NOT EXISTS pos_payment_history (
        id VARCHAR(50) PRIMARY KEY,
        table_name VARCHAR(50) NOT NULL,
        waiter VARCHAR(150) NOT NULL,
        time VARCHAR(20) NOT NULL,
        method VARCHAR(50) NOT NULL,
        total NUMERIC(12, 2) NOT NULL,
        paid_with NUMERIC(12, 2) NOT NULL,
        tip NUMERIC(12, 2) DEFAULT 0,
        items_summary TEXT DEFAULT '',
        items JSONB DEFAULT '[]'::jsonb,
        waiter_tips JSONB DEFAULT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    await client.query(`
      ALTER TABLE pos_payment_history
      ADD COLUMN IF NOT EXISTS waiter_tips JSONB DEFAULT NULL;
    `);

    // 8. Cierres de noche archivados
    await client.query(`
      CREATE TABLE IF NOT EXISTS pos_night_reports (
        id VARCHAR(50) PRIMARY KEY,
        date_str VARCHAR(100) NOT NULL,
        total_sales NUMERIC(12, 2) NOT NULL,
        cash_sales NUMERIC(12, 2) NOT NULL,
        transfer_sales NUMERIC(12, 2) NOT NULL,
        tips_pool NUMERIC(12, 2) NOT NULL,
        orders_count INT NOT NULL,
        note TEXT DEFAULT '',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        details JSONB DEFAULT NULL
      );
    `);

    await client.query(`
      ALTER TABLE pos_night_reports
      ADD COLUMN IF NOT EXISTS details JSONB DEFAULT NULL;
    `);

    // Configuración de propinas en $0 si no existe
    const tipsCheck = await client.query("SELECT * FROM pos_config WHERE key = 'general_tips_pool'");
    if (tipsCheck.rows.length === 0) {
      await client.query(`
        INSERT INTO pos_config (key, value)
        VALUES ('general_tips_pool', '0'::jsonb);
      `);
    }

    // Contraseña inicial del administrador Perello (1234 si no existe aún)
    const pwdCheck = await client.query("SELECT * FROM pos_config WHERE key = 'admin_password'");
    if (pwdCheck.rows.length === 0) {
      await client.query(`
        INSERT INTO pos_config (key, value)
        VALUES ('admin_password', '"1234"'::jsonb);
      `);
    }

    // Personal: Asegurar que exista el encargado Perello sin borrar los mozos creados
    await client.query(`
      INSERT INTO pos_staff (id, name, role)
      VALUES ('admin_perello', 'Perello (Encargado)', 'Cocina / Admin')
      ON CONFLICT (id) DO NOTHING;
    `);

    // Categorías base (si no existen aún)
    const catCheck = await client.query('SELECT COUNT(*) FROM pos_categories');
    if (parseInt(catCheck.rows[0].count) === 0) {
      await client.query(`
        INSERT INTO pos_categories (id, name, icon, sort_order) VALUES
          ('pizzas', 'Pizzas', 'fa-pizza-slice', 1),
          ('milanesas', 'Sándwiches de Milanesa', 'fa-burger', 2),
          ('minutas', 'Hamburguesas y Papas', 'fa-utensils', 3),
          ('bebidas', 'Bebidas', 'fa-wine-glass', 4);
      `);
    }

    for (const p of officialPizzas) {
      await client.query(`
        INSERT INTO pos_menu_items (id, category_id, name, price, description)
        VALUES ($1, 'pizzas', $2, $3, $4)
        ON CONFLICT (id) DO UPDATE SET
          name = EXCLUDED.name,
          price = EXCLUDED.price,
          description = EXCLUDED.description;
      `, [p.id, p.name, p.price, p.desc]);
    }

    // Sincronizar precios en tabla legacy pizzas_precios si existe
    const legacyCheck = await client.query("SELECT to_regclass('public.pizzas_precios') AS tbl");
    if (legacyCheck.rows[0] && legacyCheck.rows[0].tbl) {
      await client.query(`
        UPDATE pizzas_precios
        SET precio_entera = CASE
          WHEN name = 'Muzzarella' THEN 15000
          WHEN name IN ('Provenzal', 'Cebollada', 'Margarita') THEN 16000
          WHEN name IN ('Rucula', 'Calabresa', 'Especial', 'Napolitana') THEN 17000
          WHEN name IN ('3 Quesos', 'Roquefort', 'Anchoas') THEN 18000
          ELSE precio_entera
        END,
        updated_at = CURRENT_TIMESTAMP;
      `);
    }

    // Mesas iniciales del salón: Mesas 01 a 25 + Barra y Para Llevar
    const defaultTables = [];
    for (let i = 1; i <= 25; i++) {
      defaultTables.push(`Mesa ${i < 10 ? '0' + i : i}`);
    }
    defaultTables.push("Mesa Barra", "Para Llevar");

    for (const tbl of defaultTables) {
      await client.query(`
        INSERT INTO pos_table_orders (table_name, items, note)
        VALUES ($1, '[]'::jsonb, '')
        ON CONFLICT (table_name) DO NOTHING;
      `, [tbl]);
    }

    // Consolidar comandas activas por mesa para que cada mesa tenga 1 sola comanda en cocina
    const activeOrdersRes = await client.query("SELECT * FROM pos_kitchen_orders WHERE status != 'paid' ORDER BY created_at ASC");
    const byTable = {};
    for (const r of activeOrdersRes.rows) {
      if (!byTable[r.table_name]) byTable[r.table_name] = [];
      byTable[r.table_name].push(r);
    }
    for (const tbl of Object.keys(byTable)) {
      const orders = byTable[tbl];
      if (orders.length > 1) {
        const target = orders[orders.length - 1];
        let mergedItems = [];
        let mergedTotal = 0;
        let hasPending = false;
        let notes = [];
        for (const ord of orders) {
          const items = Array.isArray(ord.items) ? ord.items : [];
          for (const it of items) {
            const itemStatus = it.status || (ord.status === 'delivered' ? 'delivered' : 'pending');
            if (itemStatus === 'pending') hasPending = true;
            mergedItems.push({
              ...it,
              status: itemStatus
            });
            mergedTotal += Number(it.price || 0) * Number(it.qty || 1);
          }
          if (ord.note && !notes.includes(ord.note)) notes.push(ord.note);
        }
        const finalStatus = hasPending ? 'pending' : 'delivered';
        await client.query(`
          UPDATE pos_kitchen_orders
          SET items = $1::jsonb, total = $2, status = $3, note = $4
          WHERE id = $5
        `, [JSON.stringify(mergedItems), mergedTotal, finalStatus, notes.join(' | '), target.id]);

        const idsToDelete = orders.slice(0, orders.length - 1).map(o => o.id);
        await client.query("DELETE FROM pos_kitchen_orders WHERE id = ANY($1)", [idsToDelete]);
      }
    }

    await client.query('COMMIT');

    // En modo red local: si existe seed-data.json y todavía no fue importado, cargar los datos migrados una única vez
    if (useLocalDb) {
      const seedFile = path.join(__dirname, 'seed-data.json');
      if (fs.existsSync(seedFile)) {
        const importedCheck = await client.query("SELECT value FROM pos_config WHERE key = 'local_seed_imported'");
        if (importedCheck.rows.length === 0) {
          try {
            const snap = JSON.parse(fs.readFileSync(seedFile, 'utf8'));
            await client.query('BEGIN');
            for (const r of (snap.pos_config || [])) {
              await client.query('INSERT INTO pos_config (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [r.key, JSON.stringify(r.value)]);
            }
            for (const r of (snap.pos_staff || [])) {
              await client.query('INSERT INTO pos_staff (id, name, role, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, role = EXCLUDED.role', [r.id, r.name, r.role, r.created_at || new Date().toISOString()]);
            }
            for (const r of (snap.pos_categories || [])) {
              await client.query('INSERT INTO pos_categories (id, name, icon, sort_order, available_days, is_active) VALUES ($1, $2, $3, $4, $5::jsonb, $6) ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, icon = EXCLUDED.icon, sort_order = EXCLUDED.sort_order, available_days = EXCLUDED.available_days, is_active = EXCLUDED.is_active', [r.id, r.name, r.icon || 'fa-utensils', r.sort_order || 0, JSON.stringify(r.available_days || [0,1,2,3,4,5,6]), r.is_active !== false]);
            }
            for (const r of (snap.pos_menu_items || [])) {
              await client.query('INSERT INTO pos_menu_items (id, category_id, name, price, half_price, description, available_days, is_available, subcategory, per_person) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10) ON CONFLICT (id) DO UPDATE SET category_id = EXCLUDED.category_id, name = EXCLUDED.name, price = EXCLUDED.price, half_price = EXCLUDED.half_price, description = EXCLUDED.description, available_days = EXCLUDED.available_days, is_available = EXCLUDED.is_available, subcategory = EXCLUDED.subcategory, per_person = EXCLUDED.per_person', [r.id, r.category_id, r.name, r.price, r.half_price ?? null, r.description || '', r.available_days ? JSON.stringify(r.available_days) : null, r.is_available !== false, r.subcategory || '', Boolean(r.per_person)]);
            }
            for (const r of (snap.pos_table_orders || [])) {
              await client.query('INSERT INTO pos_table_orders (table_name, items, note) VALUES ($1, $2::jsonb, $3) ON CONFLICT (table_name) DO UPDATE SET items = EXCLUDED.items, note = EXCLUDED.note', [r.table_name, JSON.stringify(r.items || []), r.note || '']);
            }
            for (const r of (snap.pos_night_reports || [])) {
              await client.query('INSERT INTO pos_night_reports (id, date_str, total_sales, cash_sales, transfer_sales, tips_pool, orders_count, note, created_at, details) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb) ON CONFLICT (id) DO NOTHING', [r.id, r.date_str, r.total_sales, r.cash_sales, r.transfer_sales, r.tips_pool, r.orders_count, r.note || '', r.created_at || new Date().toISOString(), r.details ? JSON.stringify(r.details) : null]);
            }
            for (const r of (snap.pos_payment_history || [])) {
              await client.query('INSERT INTO pos_payment_history (id, table_name, waiter, time, method, total, paid_with, tip, items_summary, items, waiter_tips, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12) ON CONFLICT (id) DO NOTHING', [r.id, r.table_name, r.waiter, r.time, r.method, r.total, r.paid_with, r.tip, r.items_summary || '', JSON.stringify(r.items || []), r.waiter_tips ? JSON.stringify(r.waiter_tips) : null, r.created_at || new Date().toISOString()]);
            }
            for (const r of (snap.pos_kitchen_orders || [])) {
              await client.query('INSERT INTO pos_kitchen_orders (id, table_name, waiter_name, time, status, printed, items, total, note, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10) ON CONFLICT (id) DO NOTHING', [r.id, r.table_name, r.waiter_name, r.time, r.status, Boolean(r.printed), JSON.stringify(r.items || []), r.total, r.note || '', r.created_at || new Date().toISOString()]);
            }
            await client.query("INSERT INTO pos_config (key, value) VALUES ('local_seed_imported', 'true'::jsonb) ON CONFLICT (key) DO UPDATE SET value = 'true'::jsonb");
            await client.query('COMMIT');
            console.log('Datos iniciales (seed-data.json) importados automáticamente a la base local.');
          } catch (seedErr) {
            await client.query('ROLLBACK');
            console.warn('Advertencia importando seed-data.json:', seedErr.message);
          }
        }
      }
    }

    console.log(useLocalDb ? 'Base de datos PostgreSQL local (offline) lista y sincronizada.' : 'Base de datos Neon PostgreSQL conectada y sincronizada.');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Error al inicializar la base de datos:', err);
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  pool,
  initDatabase,
  officialPizzas,
  useLocalDb,
  localDbPath
};
