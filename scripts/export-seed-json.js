const fs = require('fs');
const path = require('path');

process.env.LOCAL_DB = '1';
const { pool } = require('../db');

(async () => {
  const snapshot = {
    exportedAt: new Date().toISOString(),
    pos_config: (await pool.query('SELECT * FROM pos_config')).rows,
    pos_staff: (await pool.query('SELECT * FROM pos_staff')).rows,
    pos_categories: (await pool.query('SELECT * FROM pos_categories')).rows,
    pos_menu_items: (await pool.query('SELECT * FROM pos_menu_items')).rows,
    pos_table_orders: (await pool.query('SELECT * FROM pos_table_orders')).rows,
    pos_night_reports: (await pool.query('SELECT * FROM pos_night_reports')).rows,
    pos_payment_history: (await pool.query('SELECT * FROM pos_payment_history')).rows,
    pos_kitchen_orders: (await pool.query('SELECT * FROM pos_kitchen_orders')).rows
  };
  const outPath = path.join(__dirname, '..', 'seed-data.json');
  fs.writeFileSync(outPath, JSON.stringify(snapshot), 'utf8');
  console.log('SEED_JSON_OK:', Math.round(fs.statSync(outPath).size / 1024), 'KB', {
    items: snapshot.pos_menu_items.length,
    reports: snapshot.pos_night_reports.length,
    staff: snapshot.pos_staff.length,
    tables: snapshot.pos_table_orders.length
  });
  await pool.end();
})().catch(e => { console.error(e); process.exit(1); });
