// Vocabulario de librería: cómo escriben los colegios un producto y cómo se llama en el catálogo.
// Se aplica sobre el texto ya normalizado (minúsculas, sin tildes, en singular: ver normalizar en texto.js).
// No reemplaza la línea: genera una segunda versión «traducida» que también se compara con el catálogo.
// Para agregar un término: [expresión sobre el texto normalizado, texto equivalente en el catálogo].
export const EQUIVALENCIAS = [
  [/\bplumon(e)?\b/g, 'marcador'],
  [/\b(lapiz )?scripto\b/g, 'marcador'],
  [/\brayon\b/g, 'marcador'],
  [/\blapiz corrector\b/g, 'corrector'],
  [/^goma$/g, 'goma de borrar'],
  [/\bplumon(e)? de pizarra\b/g, 'marcador pizarra'],
  [/\bpegamento (adhesivo )?(en )?barra\b/g, 'adhesivo en barra'],
  [/\bstick fix\b/g, 'adhesivo en barra'],
  [/\b(cola fria|colafria|multifix|adhesivo escolar|pegamento liquido|silicona liquida)\b/g, 'pegamento liquido'],
  [/\bpost ?it\b/g, 'notas adhesivas'],
  [/\bcroquera\b/g, 'cuaderno croquis'],
  [/\btira ?linea\b/g, 'tiralinea'],
  [/\b(masking tape|cinta (de papel )?(para )?enmascarar|cinta de papel)\b/g, 'cinta adhesiva'],
  [/\bcinta (doble faz|doble contacto|transparente|de embalaje|embalaje)\b/g, 'cinta adhesiva'],
  [/\b(lapiz de cera|crayon|crayola)\b/g, 'crayones'],
  [/\bpocillo\b/g, 'cavidades'],
  [/\btabla periodica\b/g, 'lamina tabla periodica'],
  [/\blamina(s)? (para )?termolaminar\b/g, 'lamina termolaminado'],
  [/\b(lapiz|lapice) bicolor\b/g, 'lap lyra bicolor'],
  [/\bblock (medium|mediano)\b/g, 'block de dibujo'],
  [/\bblock de cuadernillo\b/g, 'hoja cuadernillo'],
  [/\bcartulina espanola\b/g, 'cartulina'],
  [/\bset de geometria\b/g, 'set geometria'],
  [/\bbarra(s)? de silicona\b/g, 'barras de silicona'],
  [/\bpompon(e)?\b/g, 'pompom'],
  [/\b(acrilico|pintura acrilica)\b/g, 'acrilico'],
  [/\bsacapunta\b/g, 'sacapuntas'],
  [/\b(goma de miga|goma miga)\b/g, 'goma de borrar'],
  [/\b(caja|contenedor|organizador) plastic[oa]\b/g, 'caja organizadora'],
  [/\bpapel craft\b/g, 'papel kraft'],
  [/\b(mantel individual|cubre ?mesa)\b/g, 'individual'],
  [/\bpince\b/g, 'pincel'],
  [/\bcalculadora (cientifica|grafica|basica)\b/g, 'calculadora'],
  // «1 universitario» o «1 college» sin decir cuaderno
  [/(?<!cuaderno )\b(universitario|college)\b/g, 'cuaderno $1'],
  [/\bcuadro grande\b/g, '7 mm'],
  [/\bcuadro chico\b/g, '5 mm'],
];

/** Texto normalizado con los términos del colegio cambiados por los del catálogo (vuelve a pasar por normalizar
 *  antes de comparar). Igual al original si nada aplica. */
export function traducir(normalizado) {
  let t = normalizado;
  for (const [patron, reemplazo] of EQUIVALENCIAS) t = t.replace(patron, reemplazo);
  return t.replace(/\s+/g, ' ').trim();
}
