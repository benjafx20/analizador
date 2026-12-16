import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { crearD1 } from './helpers/d1.js';
import { candidatos, elegirProducto, emparejarLinea, nucleoLinea } from '../src/buscador.js';
import { traducir } from '../src/vocabulario.js';
import { normalizar, emparejar, ajustarEmparejamiento } from '../src/texto.js';
import { elegirArticulos, eleccionActiva, PROMPT_ELECCION } from '../src/elector.js';
import { crearLista, serializarLista, validarMetadatos } from '../src/listas.js';

const SEED = new URL('../seed/demo_catalogo_stock_simulado.sql', import.meta.url);
const GOLD = JSON.parse(fs.readFileSync(new URL('./fixtures/emparejamiento_gold.json', import.meta.url), 'utf8')).lineas;

function articulosDelSeed() {
  const sql = fs.readFileSync(SEED, 'utf8');
  const bloques = sql.split('INSERT OR IGNORE INTO articulo (nombre) VALUES').slice(1).map((s) => s.split(';')[0]).join(',');
  return [...bloques.matchAll(/\('((?:[^']|'')*)'\)/g)].map((m, i) => [i + 1, m[1].replace(/''/g, "'")]);
}
const ARTICULOS = articulosDelSeed();
const NOMBRE = new Map(ARTICULOS);
const acepta = (aceptados, nombre) => aceptados.some((a) => (a === 'NULL' ? nombre == null
  : nombre != null && (a.endsWith('*') ? nombre.startsWith(a.slice(0, -1)) : nombre === a)));

test('vocabulario: traduce términos del colegio a los del catálogo', () => {
  const t = (texto) => normalizar(traducir(normalizar(texto)));
  assert.equal(t('plumón negro permanente'), normalizar('marcador negro permanente'));
  assert.equal(t('Pegamento en barra grande'), normalizar('adhesivo en barra grande'));
  assert.equal(t('post-it pequeño'), normalizar('notas adhesivas pequeño'));
  assert.equal(t('Croquera mediana'), normalizar('cuaderno croquis mediana'));
  assert.equal(t('Goma'), normalizar('goma de borrar'));
  assert.equal(t('goma eva'), normalizar('goma eva'), 'goma eva no se convierte en goma de borrar');
});

test('núcleo: el producto de «carpeta de cartulinas» es la cartulina, no la carpeta', () => {
  const n = (texto) => nucleoLinea(normalizar(texto));
  assert.equal(n('Carpeta de cartulinas de colores'), 'cartulina');
  assert.equal(n('Caja de 12 lápices de colores'), 'lapiz');
  assert.equal(n('Carpeta de color azul con acoclip'), 'carpeta');
  assert.equal(n('Carpeta plastificada con acoclip'), 'carpeta');
  assert.equal(n('Set de acrílicos'), 'acrilico');
});

test('búsqueda sin IA: casos que antes fallaban', () => {
  const nombre = (texto) => { const r = emparejarLinea(texto, ARTICULOS); return [r.estado, NOMBRE.get(r.articuloId) ?? null]; };
  assert.deepEqual(nombre('Pegamento en barra'), ['RECONOCIDO', 'Adhesivo en barra']);
  assert.equal(nombre('plumón negro permanente punta redonda')[1].startsWith('Marcador'), true);
  assert.notEqual(nombre('Carpeta de cartulina española')[1], 'Carpeta', 'el producto es la cartulina, no la carpeta');
  assert.deepEqual(nombre('Tabla periódica'), ['RECONOCIDO', 'Lamina tabla periodica']);
});

test('set de referencia (150 líneas, 689 de las 1.113 de las listas 2026): la búsqueda mejora sobre el método anterior', () => {
  let antes = 0, ahora = 0, ahoraMal = 0, total = 0, recall = 0, conRespuesta = 0;
  for (const g of GOLD) {
    total += g.veces;
    let r = emparejar(g.texto, ARTICULOS);
    r = ajustarEmparejamiento(g.texto, NOMBRE.get(r[0]), r);
    if (r[1] === 'RECONOCIDO' && acepta(g.aceptados, NOMBRE.get(r[0]))) antes += g.veces;
    const e = emparejarLinea(g.texto, ARTICULOS);
    if (e.estado === 'RECONOCIDO') { if (acepta(g.aceptados, NOMBRE.get(e.articuloId))) ahora += g.veces; else ahoraMal += g.veces; }
    const positivos = g.aceptados.filter((a) => a !== 'NULL');
    if (positivos.length) {
      conRespuesta += g.veces;
      if (e.candidatos.some(([id]) => acepta(positivos, NOMBRE.get(id)))) recall += g.veces;
    }
  }
  assert.equal(total, 689);
  // Antes: 408 líneas reconocidas y correctas (59 %). Ahora, sin IA: 563 (82 %), y menos reconocidas erróneas (31 → 19).
  assert.ok(ahora >= 550, `reconocidas correctas: ${ahora} (antes ${antes})`);
  assert.ok(ahora > antes + 100);
  assert.ok(ahoraMal <= 25, `reconocidas erróneas: ${ahoraMal}`);
  // El artículo correcto está entre los 15 candidatos que recibe Gemini en el 98 % de los casos.
  assert.ok(recall / conRespuesta >= 0.97, `recall@15 ${(recall / conRespuesta).toFixed(3)}`);
});

/** Sustituye fetch por una respuesta fija de Gemini y devuelve las llamadas. */
async function conGemini(respuesta, prueba) {
  const original = globalThis.fetch;
  const llamadas = [];
  globalThis.fetch = async (url, init) => {
    llamadas.push({ url: String(url), body: JSON.parse(init.body) });
    if (respuesta instanceof Error) throw respuesta;
    const { status = 200, cuerpo } = respuesta;
    return new Response(JSON.stringify(cuerpo), { status, headers: { 'content-type': 'application/json' } });
  };
  try { await prueba(llamadas); } finally { globalThis.fetch = original; }
}
const eleccion = (arr) => ({ cuerpo: { candidates: [{ content: { parts: [{ text: JSON.stringify(arr) }] } }] } });
const ENV = { GEMINI_API_KEY: 'clave', ELECCION_IA: '1', GEMINI_RETRY_BASE_MS: 1 };

test('elector: solo acepta ids ofrecidos y traduce la confianza a estados', async () => {
  const consultas = [
    { texto: 'plumón negro', candidatos: [[10, 'Marcador'], [11, 'Plumas surtidas']] },
    { texto: 'pegamento en barra', candidatos: [[20, 'Adhesivo en barra']] },
    { texto: 'tarro para el agua', candidatos: [[30, 'Plasticina']] },
    { texto: 'algo dudoso', candidatos: [[40, 'Papel']] },
    { texto: 'id inventado', candidatos: [[50, 'Regla 20 cm']] },
  ];
  await conGemini(eleccion([
    { i: 0, id: 10, confianza: 'alta' }, { i: 1, id: 20, confianza: 'media' }, { i: 2, id: null, confianza: 'alta' },
    { i: 3, id: null, confianza: 'media' }, { i: 4, id: 999, confianza: 'alta' }, { i: 0, id: 11, confianza: 'alta' },
  ]), async (llamadas) => {
    const r = await elegirArticulos(ENV, consultas);
    assert.deepEqual(r, [
      { articuloId: 10, estado: 'RECONOCIDO', confianza: 0.95 },
      { articuloId: 20, estado: 'DUDOSO', confianza: 0.75 },
      { articuloId: null, estado: 'NO_ENCONTRADO', confianza: 0 },
      null, null,
    ]);
    assert.equal(llamadas.length, 1);
    const cuerpo = llamadas[0].body;
    assert.equal(cuerpo.contents[0].parts[0].text, PROMPT_ELECCION);
    assert.deepEqual(JSON.parse(cuerpo.contents[0].parts[1].text)[0], { i: 0, linea: 'plumón negro', candidatos: [{ id: 10, nombre: 'Marcador' }, { id: 11, nombre: 'Plumas surtidas' }] });
    assert.equal(cuerpo.generationConfig.responseSchema.type, 'ARRAY');
  });
});

test('elector: se activa solo con clave y ELECCION_IA = "1"', () => {
  assert.equal(eleccionActiva({ GEMINI_API_KEY: 'x', ELECCION_IA: '1' }), true);
  assert.equal(eleccionActiva({ GEMINI_API_KEY: 'x' }), false);
  assert.equal(eleccionActiva({ ELECCION_IA: '1' }), false);
});

function base() {
  const d = crearD1();
  d.db.exec("INSERT INTO users(id, username, password_hash, role) VALUES (1,'vendedor1','x','Vendedor')");
  d.db.exec(fs.readFileSync(SEED, 'utf8'));
  return d;
}

test('crear lista: Gemini corrige el emparejamiento y, si falla, queda el emparejamiento por texto', async () => {
  const { db, env } = base();
  const idDe = (nombre) => db.prepare('SELECT id FROM articulo WHERE nombre = ?').get(nombre).id;
  const lineas = ['1 Carpeta de cartulina española', '2 Pegamento en barra'];
  const e = { ...env, ...ENV };
  await conGemini(eleccion([{ i: 0, id: idDe('Cartulina'), confianza: 'alta' }, { i: 1, id: idDe('Adhesivo en barra'), confianza: 'alta' }]), async (llamadas) => {
    const datos = await serializarLista(env, await crearLista(e, 1, lineas, 'MANUAL', validarMetadatos({})));
    assert.deepEqual(datos.lineas.map((l) => [l.articulo, l.estado]), [['Cartulina', 'RECONOCIDO'], ['Adhesivo en barra', 'RECONOCIDO']]);
    assert.ok(datos.lineas.every((l) => l.producto), 'cada línea trae el producto sugerido del artículo elegido');
    const enviadas = JSON.parse(llamadas[0].body.contents[0].parts[1].text);
    assert.ok(enviadas[0].candidatos.some((c) => c.nombre === 'Cartulina'));
  });
  await conGemini({ status: 400, cuerpo: { error: { message: 'mal' } } }, async () => {
    const datos = await serializarLista(env, await crearLista(e, 1, lineas, 'MANUAL', validarMetadatos({})));
    assert.equal(datos.lineas[1].articulo, 'Adhesivo en barra', 'sin Gemini la lista igual se crea');
  });
  await conGemini(new Error('sin red'), async () => {
    assert.ok(await crearLista(e, 1, lineas, 'MANUAL', validarMetadatos({})));
  });
});

test('crear lista: una corrección previa del vendedor (sinónimo pendiente) va primera entre los candidatos', async () => {
  const { db, env } = base();
  const tijera = db.prepare("SELECT id FROM articulo WHERE nombre = 'Tijera'").get().id;
  db.prepare('INSERT INTO sinonimos(texto, articulo_id, aprobado) VALUES (?, ?, 0)').run(normalizar('tijera punta roma'), tijera);
  await conGemini(eleccion([{ i: 0, id: tijera, confianza: 'alta' }]), async (llamadas) => {
    await crearLista({ ...env, ...ENV }, 1, ['1 tijera punta roma'], 'MANUAL', validarMetadatos({}));
    assert.equal(JSON.parse(llamadas[0].body.contents[0].parts[1].text)[0].candidatos[0].nombre, 'Tijera');
  });
});

test('candidatos: devuelve como máximo el límite pedido', () => {
  assert.equal(candidatos('cuaderno', ARTICULOS, 5).length, 5);
});

test('buscador manual: sinónimos, abreviaturas, errores de escritura y sin resultados sin relación', async () => {
  const { filtrarPorPalabras } = await import('../src/listas.js');
  const productos = [...fs.readFileSync(SEED, 'utf8').matchAll(/VALUES \('P\d+', '([^']*)', .*?, (\d+), \d+, /g)].map((m) => ({ nombre: m[1], precio: Number(m[2]) }));
  const buscar = (q) => filtrarPorPalabras(q, productos.map((p) => [p, p.nombre])).map((p) => p.nombre);
  assert.ok(buscar('rayones').slice(0, 5).every((n) => n.startsWith('MARCADOR')), 'rayones = marcadores, no lápices ni gomas');
  assert.ok(buscar('plumon negro').slice(0, 5).every((n) => /MARCADOR|PLUMON/.test(n) && n.includes('NEGRO')));
  assert.ok(buscar('pegamento barra')[0].startsWith('ADHESIVO EN BARRA'));
  assert.ok(buscar('gomaa')[0].startsWith('GOMA'), 'error de escritura');
  assert.ok(buscar('cuad univ')[0].startsWith('CUAD'), 'abreviatura');
  assert.ok(buscar('cuaderno college matematica')[0].startsWith('CUADERNO COLLEGE'), 'sin coincidencia completa muestra los más cercanos');
  assert.deepEqual(buscar('xyzabc'), [], 'nada parecido: lista vacía en vez de productos al azar');
});

test('candidatos: los articulos del tipo pedido siempre llegan a Gemini', () => {
  const nombres = (texto) => candidatos(texto, ARTICULOS).map(([id]) => NOMBRE.get(id));
  assert.ok(nombres('Set de acuarelas').includes('Acuarela 12 col 30 mm Giotto'), 'set de acuarelas debe ofrecer la acuarela');
  const nombre = (texto) => NOMBRE.get(emparejarLinea(texto, ARTICULOS).articuloId) ?? null;
  assert.notEqual(nombre('Set de acuarelas'), 'Resma de papel');
  assert.equal(nombre('1 universitario cuadriculado'), 'Cuaderno universitario');
});

test('producto sugerido: se elige el que calza con la linea y, si nada distingue, el mas barato', () => {
  const diccionarios = [[1, 'DICCIONARIO ESPAOL MINI SOPENA'], [2, 'DICCIONARIO INGLES ESPAOL MINI SOPENA'], [3, 'DICCIONARIO ARISTOS SOPENA']];
  assert.equal(elegirProducto('Diccionario inglés-español', diccionarios, 'Diccionario'), 2);
  assert.equal(elegirProducto('Diccionario español', diccionarios, 'Diccionario'), 1);
  assert.equal(elegirProducto('Diccionario', diccionarios, 'Diccionario'), 1);
  const lapices = [[10, 'LAPIZ PASTA MURANO AZUL'], [11, 'LAPIZ PASTA MURANO NEGRO'], [12, 'LAPIZ PASTA BIC ROJO']];
  assert.equal(elegirProducto('lápiz pasta rojo', lapices, 'Lápiz pasta'), 12);
  assert.equal(elegirProducto('lápiz pasta', lapices, 'Lápiz pasta'), 10);
  assert.equal(elegirProducto('algo', [], 'X'), null);
});

test('lectura: el prompt pide separar el contenido de un estuche y completar «universitario»', async () => {
  const { PROMPT } = await import('../src/lector.js');
  assert.match(PROMPT, /estuche/);
  assert.match(PROMPT, /cuaderno universitario/);
});
