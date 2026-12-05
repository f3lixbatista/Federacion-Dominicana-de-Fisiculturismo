// Qué puede cambiar un atleta de su propia ficha, en «Mis datos» y al reenviar la afiliación.
const { supabaseAdmin } = require('../config/supabase');
const { normalizarNombre } = require('./textoService');
const { formatearCedula } = require('./idfdffService');
const federacion = require('../config/federacion');

const IDENTIDAD = ['nombre', 'cedula', 'pasaporte', 'fecha_nacimiento', 'sexo'];
const LIBRES = ['nacionalidad', 'ocupacion', 'calle', 'sector', 'municipio', 'provincia', 'pais', 'postal', 'celular', 'telfijo', 'instagram', 'gimnasio'];
const CAMPOS = [...IDENTIDAD, ...LIBRES, 'peso', 'estatura'];
const COLUMNAS = [...CAMPOS, 'estatus_afiliacion', 'fecha_ultima_renovacion', 'pesaje_evento_id'].join(', ');
const EVENTO_ABIERTO = ['inscripcion', 'pesaje', 'en_progreso'];

class DatosInvalidos extends Error {}

async function pesadoEnEventoAbierto(idAtleta, eventoPesaje) {
    const { data: filas, error } = await supabaseAdmin
        .from('competidores').select('id_evento').eq('atleta_id', idAtleta).eq('estatus_pesaje', 'aprobado');
    if (error) throw error;
    const ids = [...new Set([eventoPesaje, ...filas.map(f => f.id_evento)].filter(Boolean))];
    if (!ids.length) return false;
    const { data, error: errEventos } = await supabaseAdmin.from('eventos').select('id').in('id', ids).in('estado', EVENTO_ABIERTO);
    if (errEventos) throw errEventos;
    return data.length > 0;
}

// La identidad se cierra cuando la federación ya validó al atleta alguna vez; lo que esté vacío se
// puede completar. Las medidas se cierran mientras valga un pesaje oficial.
async function camposBloqueados(idAtleta, atleta) {
    const validado = atleta.estatus_afiliacion !== 'pendiente' || !!atleta.fecha_ultima_renovacion;
    const bloqueados = new Set(validado ? IDENTIDAD.filter(c => atleta[c]) : []);
    if (await pesadoEnEventoAbierto(idAtleta, atleta.pesaje_evento_id)) {
        ['peso', 'estatura', 'sexo', 'fecha_nacimiento'].forEach(c => bloqueados.add(c));
    }
    return bloqueados;
}

const medida = (valor, minimo, maximo, mensaje) => {
    const n = Number(valor);
    if (!(n >= minimo && n <= maximo)) throw new DatosInvalidos(mensaje);
    return n;
};

const VALIDAR = {
    nombre: (v) => normalizarNombre(v),
    cedula: (v) => formatearCedula(v),
    sexo: (v) => {
        if (!['M', 'F'].includes(v)) throw new DatosInvalidos('Indica el sexo.');
        return v;
    },
    fecha_nacimiento: (v) => {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || v >= federacion.hoy() || v < '1920-01-01') throw new DatosInvalidos('Revisa la fecha de nacimiento.');
        return v;
    },
    peso: (v) => medida(v, 15, 250, 'Revisa el peso: va en kilogramos (ej. 76.5).'),
    estatura: (v) => medida(v, 90, 250, 'Revisa la estatura: va en centímetros (ej. 175).')
};

// Devuelve solo lo que cambia. Un campo que no se tocó no se valida: los datos importados traen
// valores que hoy no pasarían la regla y no deben impedir guardar lo demás.
function cambiosPermitidos(entrada, atleta, bloqueados) {
    const cambios = {};
    for (const campo of CAMPOS) {
        if (!Object.hasOwn(entrada || {}, campo) || bloqueados.has(campo)) continue;
        const texto = String(entrada[campo] ?? '').trim();
        if (texto === String(atleta[campo] ?? '').trim()) continue;
        if (!texto) {
            if (LIBRES.includes(campo)) cambios[campo] = null;
            continue;
        }
        if (texto.length > 120) throw new DatosInvalidos('Uno de los datos es demasiado largo.');
        cambios[campo] = VALIDAR[campo] ? VALIDAR[campo](texto) : texto;
    }
    return cambios;
}

module.exports = { camposBloqueados, cambiosPermitidos, DatosInvalidos, CAMPOS, COLUMNAS };
