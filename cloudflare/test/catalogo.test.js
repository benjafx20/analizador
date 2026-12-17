import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { crearD1, sembrar } from './helpers/d1.js';
import { ARTICULO_SIN_CLASIFICAR, sincronizarCatalogo } from '../src/catalogo.js';
import { buscarProductos, crearLista, validarMetadatos } from '../src/listas.js';

// POS simulado por el binding (POS_EXTERNO distinto de "1"): sirve el catálogo por páginas de 2.
function posConCatalogo(productos, { status = 200 } = {}) {
  const llamadas = [];
  return {
    llamadas,
    fetch: async (url, init) => {
      const u = new URL(String(url));
      llamadas.push({ ruta: u.pathname, pagina: Number(u.searchParams.get('pagina')), auth: init.headers.Authorization });
      if (status !== 200) return new Response('{}', { status });
      const pagina = Number(u.searchParams.get('pagina'));
      const trozo = productos.slice((pagina - 1) * 2, pagina * 2);
      return new Response(JSON.stringify({ productos: trozo, pagina, siguiente: pagina * 2 < productos.length ? pagina + 1 : null }), { status: 200 });
    },
  };
}
const prod = (sku, extra = {}) => ({ sku, nombre: `Producto ${sku}`, precio: 1000, stock: 5, activo: true, codigo_barras: '', marca: '', categoria: '', articulo: '', ...extra });

function entorno(catalogo, extra = {}) {
  const d = crearD1();
  sembrar(d.db);
  const POS = posConCatalogo(catalogo);
  return { db: d.db, POS, env: { ...d.env, POS_API_URL: 'https://pos.example', POS_INTEGRATION_TOKEN: 'token-pos', POS, ...extra } };
}
const fila = (db, sku) => db.prepare('SELECT p.*, a.nombre AS articulo FROM producto p JOIN articulo a ON a.id = p.articulo_id WHERE sku = ?').get(sku);

/** Sustituye fetch global (Gemini) y devuelve las llamadas. */
async function conGemini(eleccion, prueba) {
  const original = globalThis.fetch;
  const llamadas = [];
  globalThis.fetch = async (url, init) => {
    llamadas.push({ url: String(url), cuerpo: JSON.parse(init.body) });
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(eleccion) }] } }] }), { status: 200 });
  };
  try { await prueba(llamadas); } finally { globalThis.fetch = original; }
}

test('sincroniza desde el POS: crea, actualiza, desactiva y toma el artículo que viene del POS', async () => {
  const { db, env, POS } = entorno([
    prod('CU-001', { nombre: 'Cuaderno universitario económico', precio: 2100, stock: 3, codigo_barras: '780100000001' }),
    prod('LG-001', { nombre: 'Lápiz grafito económico', precio: 100, activo: false }),
    prod('NEW-1', { nombre: 'Pegamento en barra Pritt 21 g', articulo: '  ADHESIVO en barra ' }),
    prod('NEW-2', { nombre: 'Tijera punta roma' }),
    prod('', { nombre: 'sin sku' }),
  ]);
  const r = await sincronizarCatalogo(env, { ahora: '2026-12-17T01:00:00.000Z' });

  assert.equal(r.ok, true, r.error);
  assert.deepEqual(POS.llamadas.map((l) => [l.ruta, l.pagina, l.auth]), [1, 2, 3].map((p) => ['/api/integracion/catalogo', p, 'Bearer token-pos']));
  assert.equal(r.total_pos, 4);
  assert.equal(r.creados, 2);
  assert.equal(r.actualizados, 2);
  assert.equal(r.desactivados, 9, 'los productos locales que no están en el POS quedan inactivos');
  assert.equal(r.sin_clasificar, 1);

  const cuaderno = fila(db, 'CU-001');
  assert.deepEqual([cuaderno.precio, cuaderno.stock, cuaderno.activo, cuaderno.articulo, cuaderno.articulo_origen], [2100, 3, 1, 'Cuaderno universitario', 'SEMILLA'], 'se conserva el artículo que ya tenía');
  assert.equal(fila(db, 'LG-001').activo, 0);
  assert.deepEqual([fila(db, 'NEW-1').articulo, fila(db, 'NEW-1').articulo_origen], ['Adhesivo en barra', 'POS']);
  assert.deepEqual([fila(db, 'NEW-2').articulo, fila(db, 'NEW-2').articulo_origen], [ARTICULO_SIN_CLASIFICAR, 'PENDIENTE']);
  assert.equal(fila(db, 'RG-001').activo, 0);

  const estado = db.prepare('SELECT * FROM sync_catalogo').get();
  assert.equal(estado.ultima_ok, '2026-12-17T01:00:00.000Z');
  assert.equal(estado.ultimo_error, null);

  const otra = await sincronizarCatalogo(env);
  assert.deepEqual([otra.creados, otra.actualizados, otra.desactivados, otra.sin_cambios], [0, 0, 0, 4], 'la segunda vez no reescribe nada');
});

test('lo que elige una persona en el Admin se conserva; el POS manda si trae artículo', async () => {
  const catalogo = [prod('NEW-2', { nombre: 'Tijera punta roma' })];
  const { db, env } = entorno(catalogo);
  await sincronizarCatalogo(env);
  db.prepare("UPDATE producto SET articulo_id = 3, articulo_origen = 'MANUAL' WHERE sku = 'NEW-2'").run();
  catalogo[0].precio = 1500;
  await sincronizarCatalogo(env);
  assert.deepEqual([fila(db, 'NEW-2').articulo, fila(db, 'NEW-2').articulo_origen, fila(db, 'NEW-2').precio], ['Regla 30 cm', 'MANUAL', 1500]);
  catalogo[0].articulo = 'Adhesivo en barra';
  await sincronizarCatalogo(env);
  assert.deepEqual([fila(db, 'NEW-2').articulo, fila(db, 'NEW-2').articulo_origen], ['Adhesivo en barra', 'POS']);
});

test('la IA clasifica los nuevos sin artículo: alta queda asignado, si duda queda sin clasificar con sugerencia', async () => {
  const { db, env } = entorno([
    prod('NEW-1', { nombre: 'Pegamento en barra Pritt 21 g' }),
    prod('NEW-2', { nombre: 'Regla metálica 30 cm' }),
  ], { GEMINI_API_KEY: 'clave', ELECCION_IA: '1' });
  await conGemini([{ i: 0, id: 4, confianza: 'alta' }, { i: 1, id: 3, confianza: 'media' }], async (llamadas) => {
    const r = await sincronizarCatalogo(env);
    assert.equal(r.ok, true, r.error);
    assert.equal(llamadas.length, 1, 'una sola llamada a Gemini para todos los pendientes');
    assert.deepEqual(llamadas[0].cuerpo.contents[0].parts[1].text.includes('Pegamento en barra Pritt 21 g'), true);
    assert.deepEqual([r.clasificados_ia, r.sin_clasificar], [1, 1]);
    assert.deepEqual([fila(db, 'NEW-1').articulo, fila(db, 'NEW-1').articulo_origen], ['Adhesivo en barra', 'IA']);
    const dudoso = fila(db, 'NEW-2');
    assert.deepEqual([dudoso.articulo, dudoso.articulo_origen, dudoso.articulo_sugerido_id, dudoso.ia_intentada], [ARTICULO_SIN_CLASIFICAR, 'PENDIENTE', 3, 1]);
    await sincronizarCatalogo(env);
    assert.equal(llamadas.length, 1, 'no se vuelve a gastar Gemini en el mismo producto');
  });
});

test('si el POS falla o viene vacío no se toca el catálogo y queda el error registrado', async () => {
  for (const [POS, error] of [[posConCatalogo([], { status: 500 }), /HTTP 500/], [posConCatalogo([]), /vacío/]]) {
    const { db, env } = entorno([]);
    const r = await sincronizarCatalogo({ ...env, POS });
    assert.equal(r.ok, false);
    assert.match(r.error, error);
    assert.match(db.prepare('SELECT ultimo_error FROM sync_catalogo').get().ultimo_error, error);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM producto WHERE activo = 1').get().n, 11);
  }
  const { env } = entorno([]);
  assert.equal((await sincronizarCatalogo({ ...env, POS_INTEGRATION_TOKEN: '' })).omitida, true);
});

test('las listas no ofrecen productos inactivos ni «Sin clasificar»; la búsqueda manual sí encuentra los sin clasificar', async () => {
  const { env } = entorno([
    prod('CU-001', { nombre: 'Cuaderno universitario económico', activo: false }),
    prod('CU-014', { nombre: 'Cuaderno universitario premium' }),
    prod('NEW-2', { nombre: 'Tijera punta roma' }),
  ]);
  await sincronizarCatalogo(env);
  const id = await crearLista(env, 1, ['3 cuadernos universitarios 100 hojas', '1 tijera punta roma'], 'MANUAL', validarMetadatos({}));
  const lineas = (await env.DB.prepare('SELECT producto_id, articulo_id FROM detalle_lista WHERE lista_id = ? ORDER BY id').bind(id).all()).results;
  assert.equal(lineas[0].producto_id, 2, 'el cuaderno inactivo no se elige');
  assert.equal(lineas[1].producto_id, null, 'un producto sin clasificar no se ofrece solo');
  const encontrados = await buscarProductos({ ...env, POS_API_URL: '' }, 'tijera');
  assert.deepEqual(encontrados.map((p) => p.sku), ['NEW-2']);
  assert.deepEqual((await buscarProductos({ ...env, POS_API_URL: '' }, 'cuaderno universitario')).map((p) => p.sku), ['CU-014']);
});

async function llamar(env, path, { method = 'GET', sesion = 'tok3', body, headers = {} } = {}) {
  const cabeceras = { ...(sesion ? { cookie: `sessionid=${sesion}; csrftoken=csrf`, 'x-csrftoken': 'csrf' } : {}), ...headers };
  if (body !== undefined) cabeceras['content-type'] = 'application/json';
  const r = await worker.fetch(new Request(`https://analizador.test${path}`, { method, headers: cabeceras, body: body !== undefined ? JSON.stringify(body) : undefined }), env);
  return { status: r.status, datos: await r.json().catch(() => null) };
}

test('API: artículos para el POS, sincronizar desde el Admin y solo elegir artículo cuando manda el POS', async () => {
  const { db, env } = entorno([prod('NEW-2', { nombre: 'Tijera punta roma' })]);
  assert.equal((await llamar(env, '/api/integracion/articulos', { sesion: null })).status, 401);
  const articulos = await llamar(env, '/api/integracion/articulos', { sesion: null, headers: { authorization: 'Bearer token-pos' } });
  assert.equal(articulos.status, 200);
  assert.deepEqual(articulos.datos.articulos, ['Adhesivo en barra', 'Cuaderno universitario', 'Lápiz grafito HB', 'Lápiz pasta', 'Regla 30 cm']);

  const sync = await llamar(env, '/api/admin/catalogo/sincronizar', { method: 'POST' });
  assert.equal(sync.status, 200, JSON.stringify(sync.datos));
  assert.equal(sync.datos.creados, 1);
  assert.equal(sync.datos.estado.ultimo_error, null);
  assert.equal((await llamar(env, '/api/admin/catalogo/sincronizar', { method: 'POST', sesion: 'tok1' })).status, 403);
  assert.ok((await llamar(env, '/api/integracion/articulos', { sesion: null, headers: { authorization: 'Bearer token-pos' } })).datos.articulos.every((n) => n !== ARTICULO_SIN_CLASIFICAR));

  const lista = await llamar(env, '/api/admin/products?sin_clasificar=1');
  assert.deepEqual([lista.datos.desde_pos, lista.datos.sin_clasificar, lista.datos.results.map((p) => p.sku)], [true, 1, ['NEW-2']]);
  assert.equal(lista.datos.results[0].stock, undefined, 'el Admin ya no muestra stock local');
  const productoId = lista.datos.results[0].id;

  assert.equal((await llamar(env, '/api/admin/products', { method: 'POST', body: { sku: 'X', nombre: 'X', articulo_id: 1, precio: 1 } })).status, 409);
  const sinClasificar = db.prepare('SELECT id FROM articulo WHERE nombre = ?').get(ARTICULO_SIN_CLASIFICAR).id;
  assert.equal((await llamar(env, `/api/admin/products/${productoId}`, { method: 'PATCH', body: { articulo_id: sinClasificar } })).status, 400);
  const asignado = await llamar(env, `/api/admin/products/${productoId}`, { method: 'PATCH', body: { articulo_id: 3, precio: 1 } });
  assert.equal(asignado.status, 200);
  assert.deepEqual([fila(db, 'NEW-2').articulo, fila(db, 'NEW-2').articulo_origen, fila(db, 'NEW-2').precio], ['Regla 30 cm', 'MANUAL', 1000], 'el precio no se toca desde el Admin');
  assert.equal((await llamar(env, `/api/admin/catalog/articles/${sinClasificar}`, { method: 'PATCH', body: { nombre: 'Otro' } })).status, 409);
});

test('el cron llama a la sincronización', async () => {
  const { db, env } = entorno([prod('NEW-9')]);
  const pendientes = [];
  await worker.scheduled({}, env, { waitUntil: (p) => pendientes.push(p) });
  await Promise.all(pendientes);
  assert.equal(fila(db, 'NEW-9').activo, 1);
});
