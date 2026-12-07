import test from 'node:test';
import assert from 'node:assert/strict';
import { consultarStockPos } from '../src/stock.js';
import { crearD1 } from './helpers/d1.js';
import { serializarLista } from '../src/listas.js';

test('la edición puede serializar la lista sin consultar el stock al POS', async () => {
  const { db, env } = crearD1();
  db.exec(`INSERT INTO users(id, username, password_hash, role) VALUES (1, 'v', 'x', 'Vendedor');
    INSERT INTO articulo(id, nombre) VALUES (1, 'Lápiz');
    INSERT INTO producto(id, sku, nombre, articulo_id, gama_id, precio, stock) VALUES (1, 'L1', 'Lápiz', 1, (SELECT id FROM gama ORDER BY id LIMIT 1), 300, 4);
    INSERT INTO listas(id, vendedor_id, origen, creada_en) VALUES (1, 1, 'MANUAL', '2026-01-01');
    INSERT INTO detalle_lista(lista_id, texto_original, cantidad, articulo_id, producto_id, estado) VALUES (1, '2 lápices', 2, 1, 1, 'RECONOCIDO');`);
  let llamadas = 0;
  Object.assign(env, { POS_API_URL: 'https://pos.example', POS_INTEGRATION_TOKEN: 't', POS: { fetch: async () => { llamadas++; throw new Error('sin POS'); } } });
  const lista = await serializarLista(env, 1, { conStock: false });
  assert.equal(llamadas, 0);
  assert.equal(lista.total, 600);
  await assert.rejects(serializarLista(env, 1), /stock del POS/);
  assert.equal(llamadas, 1);
});

test('los lotes de stock al POS van de a 20 y en paralelo', async () => {
  let enCurso = 0, maximo = 0;
  const tamanos = [];
  const env = { POS_API_URL: 'https://pos.example', POS_INTEGRATION_TOKEN: 't', POS: { fetch: async (url, init) => {
    const { items } = JSON.parse(init.body);
    tamanos.push(items.length); enCurso++; maximo = Math.max(maximo, enCurso);
    await new Promise((r) => setTimeout(r, 20)); enCurso--;
    return new Response(JSON.stringify({ results: items.map((_, index) => ({ index, found: true, active: true, stock: 5 })) }));
  } } };
  const productos = Array.from({ length: 55 }, (_, i) => ({ sku: `S${i}` }));
  const salida = await consultarStockPos(env, productos);
  assert.deepEqual(tamanos.sort((a, b) => b - a), [20, 20, 15]);
  assert.equal(maximo, 3);
  assert.ok(salida.every((p) => p.stock === 5 && p.stock_pos_verified));
});

test('una línea solo queda reconocida si su tipo de producto está en el artículo', async () => {
  const { ajustarEmparejamiento } = await import('../src/texto.js');
  assert.deepEqual(ajustarEmparejamiento('plumón de pizarra negro', 'Pizarra', [9, 'RECONOCIDO', 0.85]), [9, 'DUDOSO', 0.7]);
  assert.deepEqual(ajustarEmparejamiento('vaso plástico para pinceles', 'Pincel', [3, 'RECONOCIDO', 0.85]), [3, 'DUDOSO', 0.7]);
  assert.deepEqual(ajustarEmparejamiento('caja de lápices de 12 colores', 'Lápices de colores', [4, 'RECONOCIDO', 0.85]), [4, 'RECONOCIDO', 0.85]);
  assert.deepEqual(ajustarEmparejamiento('cuaderno college 100 hojas', 'Cuaderno college', [5, 'RECONOCIDO', 0.85]), [5, 'RECONOCIDO', 0.85]);
  assert.deepEqual(ajustarEmparejamiento('pegam barra', 'Papel', [5, 'RECONOCIDO', 1]), [5, 'RECONOCIDO', 1], 'un sinónimo aprobado no se toca');
});

test('al reutilizar una lista guardada, los reconocidos dudosos vuelven a amarillo', async () => {
  const { reutilizarLista } = await import('../src/listas.js');
  const { db, env } = crearD1();
  db.exec(`INSERT INTO users(id, username, password_hash, role) VALUES (1, 'v', 'x', 'Vendedor');
    INSERT INTO articulo(id, nombre) VALUES (1, 'Pizarra'), (2, 'Cuaderno college');
    INSERT INTO listas(id, vendedor_id, origen, creada_en, guardada) VALUES (1, 1, 'MANUAL', '2026-01-01', 1);
    INSERT INTO detalle_lista(lista_id, texto_original, cantidad, articulo_id, estado, confianza) VALUES
      (1, '1 plumón de pizarra negro', 1, 1, 'RECONOCIDO', 0.85), (1, '1 cuaderno college 100 hojas', 1, 2, 'RECONOCIDO', 0.85);`);
  const nueva = await reutilizarLista(env, 1, 1);
  const estados = db.prepare('SELECT estado FROM detalle_lista WHERE lista_id = ? ORDER BY id').all(nueva).map((r) => r.estado);
  assert.deepEqual(estados, ['DUDOSO', 'RECONOCIDO']);
});
