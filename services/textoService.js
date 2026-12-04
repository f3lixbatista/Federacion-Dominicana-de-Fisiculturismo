const conInicialMayuscula = (palabra) =>
    palabra.replace(/(^|[-'’])(\p{L})/gu, (_, separador, letra) => separador + letra.toLocaleUpperCase('es'));

// Partículas de apellidos según la RAE (Ortografía 2010): con nombre de pila delante, «de», «del»
// y «y» van en minúscula, y también el artículo cuando sigue a «de» (Juana de la Rosa). Si la
// partícula abre el texto (apellido solo) lleva mayúscula (De la Rosa), y un apellido que empieza
// por artículo lo lleva siempre (Antonio La Merced).
const PREPOSICIONES = new Set(['de', 'del', 'y']);
const ARTICULOS = new Set(['la', 'las', 'los']);

// Lo que sigue a un «(» es una anotación del personal, por ejemplo «(REPETIDA, usar FDFF-2118)»,
// y se deja tal cual.
function normalizarNombre(texto) {
    if (typeof texto !== 'string') return texto;
    const corte = texto.indexOf('(');
    const nombre = corte === -1 ? texto : texto.slice(0, corte);
    const anotacion = corte === -1 ? '' : texto.slice(corte);
    const palabras = nombre.trim().split(/\s+/).filter(Boolean).map(p => p.toLocaleLowerCase('es'));
    const limpio = palabras
        .map((palabra, i) => {
            const particula = i > 0 && (PREPOSICIONES.has(palabra) || (ARTICULOS.has(palabra) && palabras[i - 1] === 'de'));
            return particula ? palabra : conInicialMayuscula(palabra);
        })
        .join(' ');
    return anotacion ? `${limpio} ${anotacion}` : limpio;
}

// Igual que normalizarBusquedaFDFF del navegador: sin acentos y sin guiones entre dígitos (cédulas).
const DIACRITICOS = new RegExp('[' + String.fromCharCode(0x0300) + '-' + String.fromCharCode(0x036f) + ']', 'g');
const normalizarBusqueda = (texto) => String(texto ?? '').toLowerCase().normalize('NFD')
    .replace(DIACRITICOS, '').replace(/(\d)-(?=\d)/g, '$1').replace(/\s+/g, ' ').trim();

module.exports = { normalizarNombre, normalizarBusqueda };
