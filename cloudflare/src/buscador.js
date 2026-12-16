// Búsqueda de artículos para una línea de lista: candidatos ordenados y un emparejamiento de respaldo.
// Mejora sobre emparejar() de texto.js (que se mantiene igual al port de Python): compara también la línea
// «traducida» al vocabulario del catálogo (vocabulario.js) y reconoce el producto real de líneas como
// «carpeta de cartulinas» (cartulina, no carpeta). Los candidatos son los que después elige Gemini (elector.js).
import { normalizar, pyRound2, ratio, reparar, UMBRAL_DUDOSO, UMBRAL_RECONOCIDO } from './texto.js';
import { traducir } from './vocabulario.js';

export const MAX_CANDIDATOS = 15;

const VACIAS = new Set(['de', 'del', 'la', 'el', 'los', 'las', 'con', 'para', 'y', 'o', 'u', 'en', 'a', 'al', 'un', 'una', 'uno', 'por', 'sin', 'tipo', 'tamano', 'color', 'colore', 'grande', 'mediano', 'mediana', 'pequeno', 'pequena', 'chico', 'chica']);
const UNIDADES = new Set(['cm', 'mm', 'g', 'cc', 'ml', 'kg', 'mt', 'm', 'n', 'nro', 'no', 'hojas', 'hoja', 'litro', 'unidade', 'unidad']);
// Envases o formatos: en «carpeta de cartulinas» o «caja de témpera» el producto es lo que viene después de «de».
const CONTENEDORES = new Set(['carpeta', 'block', 'pliego', 'sobre', 'caja', 'set', 'bolsa', 'paquete', 'pack', 'kit', 'juego', 'tubo', 'pote', 'frasco', 'paquetito', 'bolsita']);
const COLORES = new Set(['azul', 'rojo', 'verde', 'amarillo', 'naranjo', 'negro', 'blanco', 'morado', 'celeste', 'rosado', 'cafe', 'gris', 'transparente', 'plastificada', 'plastificado']);

const relleno = (t) => !t || /^\d+$/.test(t) || VACIAS.has(t) || UNIDADES.has(t) || t.length < 3;

/** Tipo de producto de una línea ya normalizada: la primera palabra con contenido, saltando el envase («caja de lápices» → lapiz). */
export function nucleoLinea(normalizado) {
  const t = normalizado.split(' ');
  for (let i = 0; i < t.length; i += 1) {
    if (relleno(t[i])) continue;
    if (CONTENEDORES.has(t[i]) && t[i + 1] === 'de') {
      let j = i + 2;
      while (j < t.length && relleno(t[j])) j += 1;
      if (j < t.length && !COLORES.has(t[j])) return t[j];
    }
    return t[i];
  }
  return '';
}

const tokens = (texto) => new Set(texto.split(' ').filter(Boolean));
const esNumero = (t) => /^\d+$/.test(t);

/** Igual que similitud() de texto.js, pero con los textos ya normalizados (el catálogo se normaliza una sola vez). */
function similitudNormalizada(a, tokensA, b, tokensB) {
  if (!a || !b) return 0;
  let comunes = 0;
  for (const t of tokensA) if (tokensB.has(t)) comunes += 1;
  let puntaje = Math.max(ratio(a, b), 0.85 * (comunes / tokensB.size));
  const numsA = [...tokensA].filter(esNumero);
  const numsB = [...tokensB].filter(esNumero);
  if (numsA.length && numsB.length && (numsA.length !== numsB.length || numsA.some((n) => !tokensB.has(n)))) puntaje = Math.min(puntaje, 0.70);
  return puntaje;
}

const cache = new WeakMap();
function catalogoNormalizado(articulos) {
  if (!cache.has(articulos)) {
    cache.set(articulos, articulos.map(([id, nombre]) => {
      const n = normalizar(reparar(nombre));
      const t = tokens(n);
      return { id, nombre, n, t, conNumero: [...t].some(esNumero) };
    }));
  }
  return cache.get(articulos);
}

/** Artículos más parecidos a la línea: [[id, nombre, puntaje], ...] de mayor a menor. */
export function candidatos(descripcion, articulos, limite = MAX_CANDIDATOS) {
  const original = normalizar(descripcion);
  const traducida = normalizar(traducir(original));
  const tOriginal = tokens(original);
  const tTraducida = tokens(traducida);
  const nucleo = nucleoLinea(traducida);
  const numeros = [...tOriginal].filter(esNumero);
  // palabras con contenido de la linea (sin envases): sirven para premiar articulos que las tienen
  const contenido = [...tTraducida].filter((t) => !relleno(t) && !CONTENEDORES.has(t));
  const puntuados = [];
  for (const a of catalogoNormalizado(articulos)) {
    const s = Math.max(similitudNormalizada(original, tOriginal, a.n, a.t), traducida === original ? 0 : similitudNormalizada(traducida, tTraducida, a.n, a.t));
    let orden = s;
    const conNucleo = Boolean(nucleo) && a.t.has(nucleo);
    if (conNucleo) orden += 0.08;                                 // el tipo de producto coincide
    orden += 0.02 * numeros.filter((n) => a.t.has(n)).length;     // misma medida u hojas
    if (numeros.length && !a.conNumero) orden -= 0.03;            // la línea pide medida y el artículo es genérico
    if (contenido.length) orden += 0.1 * contenido.filter((t) => a.t.has(t)).length / contenido.length;
    puntuados.push({ id: a.id, nombre: a.nombre, s, orden, n: a.t.size, conNucleo });
  }
  puntuados.sort((a, b) => b.orden - a.orden || b.n - a.n);
  const elegidos = puntuados.slice(0, limite);
  // Los articulos del mismo tipo de producto siempre van entre los candidatos, aunque su nombre sea largo
  // («set de acuarelas» debe poder elegir «Acuarela 12 col 30 mm Giotto»).
  const faltan = puntuados.slice(limite).filter((p) => p.conNucleo).slice(0, MAX_DEL_TIPO);
  if (faltan.length) elegidos.splice(limite - faltan.length, faltan.length, ...faltan);
  return elegidos.map(({ id, nombre, s }) => [id, nombre, s]);
}

const MAX_DEL_TIPO = 5;

/** Producto de un articulo que mejor calza con la linea (color, idioma, hojas, marca).
 *  productos: [[id, nombre], ...] ordenados del mas barato al mas caro. Si ninguno se distingue, el mas barato. */
export function elegirProducto(descripcion, productos, articulo = '') {
  if (!productos?.length) return null;
  if (productos.length === 1) return productos[0][0];
  const delArticulo = tokens(normalizar(reparar(articulo)));
  const palabras = [...tokens(normalizar(traducir(normalizar(descripcion))))].filter((t) => (!relleno(t) || esNumero(t)) && !delArticulo.has(t));
  const nombres = productos.map(([, nombre]) => tokens(normalizar(reparar(nombre))));
  // las palabras del articulo o que tienen todos los productos no ayudan a elegir
  const utiles = palabras.filter((p) => !nombres.every((t) => t.has(p)));
  if (!utiles.length) return productos[0][0];
  let mejor = 0, mejorPuntaje = 0;
  nombres.forEach((t, i) => {
    const puntaje = utiles.filter((p) => t.has(p)).length;
    if (puntaje > mejorPuntaje) { mejor = i; mejorPuntaje = puntaje; }
  });
  return productos[mejor][0];
}

/** Emparejamiento sin IA (respaldo y punto de partida). Devuelve { articuloId, estado, confianza, candidatos }. */
export function emparejarLinea(descripcion, articulos, sinonimos = new Map()) {
  const clave = normalizar(descripcion);
  if (sinonimos.has(clave)) return { articuloId: sinonimos.get(clave), estado: 'RECONOCIDO', confianza: 1, candidatos: [] };
  const lista = candidatos(descripcion, articulos);
  if (!lista.length) return { articuloId: null, estado: 'NO_ENCONTRADO', confianza: 0, candidatos: lista };
  const [id, nombre, s] = lista[0];
  const confianza = pyRound2(s);
  if (confianza < UMBRAL_DUDOSO) return { articuloId: null, estado: 'NO_ENCONTRADO', confianza, candidatos: lista };
  let estado = confianza >= UMBRAL_RECONOCIDO ? 'RECONOCIDO' : 'DUDOSO';
  const nucleo = nucleoLinea(normalizar(traducir(clave)));
  if (estado === 'RECONOCIDO' && nucleo && !tokens(normalizar(reparar(nombre))).has(nucleo)) estado = 'DUDOSO';
  return { articuloId: id, estado, confianza: estado === 'DUDOSO' ? Math.min(confianza, 0.7) : confianza, candidatos: lista };
}
