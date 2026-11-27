const { supabaseAdmin } = require('../config/supabase');

const PAGINA = 1000;

async function _todosLosAtletas(columnas) {
    let filas = [];
    let desde = 0;
    while (true) {
        const { data, error } = await supabaseAdmin
            .from('atletas').select(columnas).order('id').range(desde, desde + PAGINA - 1);
        if (error) throw error;
        filas = filas.concat(data || []);
        if (!data || data.length < PAGINA) return filas;
        desde += PAGINA;
    }
}

// El máximo se calcula como número: ordenando idfdff como texto, "FDFF-999" queda por encima de
// "FDFF-2163" y todo afiliado nuevo recibía FDFF-1000.
async function siguienteIdfdff() {
    const atletas = await _todosLosAtletas('idfdff');
    const maximo = atletas.reduce((max, a) => {
        const m = /^FDFF-(\d+)$/.exec(a.idfdff || '');
        return m ? Math.max(max, Number(m[1])) : max;
    }, 2104);
    return `FDFF-${maximo + 1}`;
}

// Serializa "calcular número + guardar" para que dos tablets no reciban el mismo ID.
// Válido porque la app corre en un solo proceso.
let _cola = Promise.resolve();
function conSiguienteIdfdff(tarea) {
    const turno = _cola.then(async () => tarea(await siguienteIdfdff()));
    _cola = turno.catch(() => {});
    return turno;
}

const _soloDigitos = (v) => String(v || '').replace(/\D/g, '');
const _soloAlfanum = (v) => String(v || '').replace(/[^a-z0-9]/gi, '').toUpperCase();

// Las cédulas están guardadas con y sin guiones, y muchas importadas perdieron el cero inicial:
// se comparan solo por dígitos y sin ceros a la izquierda.
const _claveCedula = (v) => _soloDigitos(v).replace(/^0+/, '');
async function buscarAtletaPorDocumento({ cedula, pasaporte, excluirId }) {
    const ced = _soloDigitos(cedula);
    const pas = _soloAlfanum(pasaporte);
    const cedulaUtil = ced.length >= 9 && !/^0+$/.test(ced);
    const pasaporteUtil = pas.length >= 6;
    if (!cedulaUtil && !pasaporteUtil) return null;

    const atletas = await _todosLosAtletas('id, idfdff, nombre, cedula, pasaporte');
    return atletas.find(a => a.id !== excluirId && (
        (cedulaUtil && _claveCedula(a.cedula) === _claveCedula(ced)) ||
        (pasaporteUtil && _soloAlfanum(a.pasaporte) === pas)
    )) || null;
}

module.exports = { siguienteIdfdff, conSiguienteIdfdff, buscarAtletaPorDocumento };
