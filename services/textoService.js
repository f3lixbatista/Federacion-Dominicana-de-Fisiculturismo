const conInicialMayuscula = (palabra) =>
    palabra.replace(/(^|[-'’])(\p{L})/gu, (_, separador, letra) => separador + letra.toLocaleUpperCase('es'));

// Nombres y apellidos: primera letra de cada palabra en mayúscula y el resto en minúsculas
// (también tras guion o apóstrofo). Lo que sigue a un «(» es una anotación del personal,
// por ejemplo «(REPETIDA, usar FDFF-2118)», y se deja tal cual.
function normalizarNombre(texto) {
    if (typeof texto !== 'string') return texto;
    const corte = texto.indexOf('(');
    const nombre = corte === -1 ? texto : texto.slice(0, corte);
    const anotacion = corte === -1 ? '' : texto.slice(corte);
    const limpio = nombre
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .map(palabra => conInicialMayuscula(palabra.toLocaleLowerCase('es')))
        .join(' ');
    return anotacion ? `${limpio} ${anotacion}` : limpio;
}

module.exports = { normalizarNombre };
