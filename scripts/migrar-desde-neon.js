/**
 * Script de migración única: copia carta, mozos, mesas, configuración y cierres
 * desde Neon PostgreSQL (DATABASE_URL en .env) hacia la base local embebida (data/pgdata).
 */
const { Pool } = require('pg');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

process.env.LOCAL_DB = '1';
const { pool: localPool, initDatabase } = require('../db');

async function run() {
  if (!process.env.DATABASE_URL) {
    console.error('Falta DATABASE_URL en .env para importar desde Neon.');
    process.exit(1);
  }

  console.log('1. Inicializando base de datos local (data/pgdata)...');
  await initDatabase();

  console.log('2. Conectando a Neon PostgreSQL...');
  const neon = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }
  });

  try {
    // 1. pos_config
    const cfg = await neon.query('SELECT key, value FROM pos_config');
    for (const r of cfg.rows) {
      await localPool.query(
        'INSERT INTO pos_config (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
        [r.key, JSON.stringify(r.value)]
      );
    }
    console.log(`   - pos_config: ${cfg.rows.length} registros`);

    // 2. pos_staff
    const staff = await neon.query('SELECT id, name, role, created_at FROM pos_staff');
    for (const r of staff.rows) {
      await localPool.query(
        'INSERT INTO pos_staff (id, name, role, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, role = EXCLUDED.role',
        [r.id, r.name, r.role, r.created_at]
      );
    }
    console.log(`   - pos_staff: ${staff.rows.length} usuarios`);

    // 3. pos_categories
    const cats = await neon.query('SELECT * FROM pos_categories');
    for (const r of cats.rows) {
      await localPool.query(
        `INSERT INTO pos_categories (id, name, icon, sort_order, available_days, is_active)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6)
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, icon = EXCLUDED.icon, sort_order = EXCLUDED.sort_order, available_days = EXCLUDED.available_days, is_active = EXCLUDED.is_active`,
        [r.id, r.name, r.icon || 'fa-utensils', r.sort_order || 0, JSON.stringify(r.available_days || [0,1,2,3,4,5,6]), r.is_active !== false]
      );
    }
    console.log(`   - pos_categories: ${cats.rows.length} categorías`);

    // 4. pos_menu_items
    const items = await neon.query('SELECT * FROM pos_menu_items');
    for (const r of items.rows) {
      await localPool.query(
        `INSERT INTO pos_menu_items (id, category_id, name, price, half_price, description, available_days, is_available, subcategory, per_person)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10)
         ON CONFLICT (id) DO UPDATE SET category_id = EXCLUDED.category_id, name = EXCLUDED.name, price = EXCLUDED.price, half_price = EXCLUDED.half_price, description = EXCLUDED.description, available_days = EXCLUDED.available_days, is_available = EXCLUDED.is_available, subcategory = EXCLUDED.subcategory, per_person = EXCLUDED.per_person`,
        [r.id, r.category_id, r.name, r.price, r.half_price ?? null, r.description || '', r.available_days ? JSON.stringify(r.available_days) : null, r.is_available !== false, r.subcategory || '', Boolean(r.per_person)]
      );
    }
    console.log(`   - pos_menu_items: ${items.rows.length} productos`);

    // 5. pos_table_orders (nombres de mesas)
    const tables = await neon.query('SELECT table_name, items, note FROM pos_table_orders');
    for (const r of tables.rows) {
      await localPool.query(
        `INSERT INTO pos_table_orders (table_name, items, note) VALUES ($1, $2::jsonb, $3)
         ON CONFLICT (table_name) DO UPDATE SET items = EXCLUDED.items, note = EXCLUDED.note`,
        [r.table_name, JSON.stringify(r.items || []), r.note || '']
      );
    }
    console.log(`   - pos_table_orders: ${tables.rows.length} mesas`);

    // 6. pos_night_reports
    const reports = await neon.query('SELECT * FROM pos_night_reports');
    for (const r of reports.rows) {
      await localPool.query(
        `INSERT INTO pos_night_reports (id, date_str, total_sales, cash_sales, transfer_sales, tips_pool, orders_count, note, created_at, details)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
         ON CONFLICT (id) DO UPDATE SET date_str = EXCLUDED.date_str, total_sales = EXCLUDED.total_sales, cash_sales = EXCLUDED.cash_sales, transfer_sales = EXCLUDED.transfer_sales, tips_pool = EXCLUDED.tips_pool, orders_count = EXCLUDED.orders_count, note = EXCLUDED.note, details = EXCLUDED.details`,
        [r.id, r.date_str, r.total_sales, r.cash_sales, r.transfer_sales, r.tips_pool, r.orders_count, r.note || '', r.created_at, r.details ? JSON.stringify(r.details) : null]
      );
    }
    console.log(`   - pos_night_reports: ${reports.rows.length} cierres archivados`);

    // 7. pos_payment_history (cobros del turno actual si hubiera)
    const payments = await neon.query('SELECT * FROM pos_payment_history');
    for (const r of payments.rows) {
      await localPool.query(
        `INSERT INTO pos_payment_history (id, table_name, waiter, time, method, total, paid_with, tip, items_summary, items, waiter_tips, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12)
         ON CONFLICT (id) DO NOTHING`,
        [r.id, r.table_name, r.waiter, r.time, r.method, r.total, r.paid_with, r.tip, r.items_summary || '', JSON.stringify(r.items || []), r.waiter_tips ? JSON.stringify(r.waiter_tips) : null, r.created_at]
      );
    }
    console.log(`   - pos_payment_history: ${payments.rows.length} cobros`);

    // 8. pos_kitchen_orders (comandas activas)
    const orders = await neon.query("SELECT * FROM pos_kitchen_orders WHERE status != 'paid'");
    for (const r of orders.rows) {
      await localPool.query(
        `INSERT INTO pos_kitchen_orders (id, table_name, waiter_name, time, status, printed, items, total, note, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10)
         ON CONFLICT (id) DO NOTHING`,
        [r.id, r.table_name, r.waiter_name, r.time, r.status, Boolean(r.printed), JSON.stringify(r.items || []), r.total, r.note || '', r.created_at]
      );
    }
    console.log(`   - pos_kitchen_orders activas: ${orders.rows.length} comandas`);

    console.log('\n[OK] Migración desde Neon a base local completada con éxito!');
  } finally {
    await neon.end();
    await localPool.end();
  }
}

run().catch(err => {
  console.error('Error en migración:', err);
  process.exit(1);
});
