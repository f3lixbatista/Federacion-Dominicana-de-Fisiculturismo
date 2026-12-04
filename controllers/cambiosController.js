// Cambios de categoría hasta que empieza la votación. Los números no se mueven: quien cambia conserva
// el suyo, quien sale libera el suyo y quien entra toma el que sigue al último.
const { supabaseAdmin } = require('../config/supabase');
const { EN_TARIMA, ordenarPorSalida } = require('../services/ordenSalidaService');
const { leerTodo } = require('../services/consultasService');
const { motivosNoElegible, esDeParejas } = require('../services/elegibilidadService');
const { resolverFaseAutomatica } = require('../services/votingService');
const { normalizarBusqueda } = require('../services/textoService');

const ESTADOS = ['inscripcion', 'pesaje', 'en_progreso'];
const NOMBRE_FASE = { eliminatoria: 'Eliminatoria', semifinal: 'Semifinal', final_r1: 'Final directa' };
const CAMPOS_ATLETA = 'id, nombre, idfdff, cedula, sexo, fecha_nacimiento, peso, estatura, estatus_afiliacion';

class Rechazo extends Error {
    constructor(mensaje, codigo = 409) { super(mensaje); this.codigo = codigo; }
}

// Dos cambios a la vez no pueden tomar el mismo número.
let cola = Promise.resolve();
const enFila = (tarea) => {
    const turno = cola.then(tarea);
    cola = turno.catch(() => {});
    return turno;
};

async function _datos(idEvento) {
    const [evento, cats, comps, votos] = await Promise.all([
        supabaseAdmin.from('eventos')
            .select('id, nombre, estado, cronograma_mc, costo_primera_cat, costo_adicional, fecha_limite_oferta, costo_oferta_primera, costo_oferta_adicional')
            .eq('id', idEvento).single(),
        supabaseAdmin.from('eventos_categorias')
            .select('id, orden_secuencia_categoria, estatus_logistica, categorias(nombre, disciplina, modalidad, division, sexo, edad_min, edad_max, parametro, peso_min, peso_max, estatura_min, estatura_max)')
            .eq('evento_id', idEvento),
        leerTodo(() => supabaseAdmin.from('competidores')
            .select(`id, evento_cat_id, atleta_id, numero_atleta, pareja_atleta_id, posicion_final, estatus_pesaje, pago_validado, uso_oferta, monto_total, musica_url, foto_atletica_url, url_comprobante_pago, fecha_subida_pago, atletas(${CAMPOS_ATLETA})`)
            .eq('id_evento', idEvento)),
        leerTodo(() => supabaseAdmin.from('votaciones_jueces').select('id, evento_cat_id').eq('id_evento', idEvento))
    ]);
    const error = evento.error || cats.error;
    if (error) throw error;

    const cerradas = new Set([
        ...votos.map(v => v.evento_cat_id),
        ...comps.filter(c => c.posicion_final != null).map(c => c.evento_cat_id)
    ]);
    const categorias = ordenarPorSalida(
        cats.data.map(c => ({ ...c, nombre: c.categorias?.nombre || 'Categoría' })),
        evento.data.cronograma_mc
    ).map(c => ({
        id: c.id,
        nombre: c.nombre,
        ficha: c.categorias || {},
        abierta: EN_TARIMA.includes(c.estatus_logistica),
        conVotos: cerradas.has(c.id),
        parejas: esDeParejas(c.categorias || {})
    }));
    return { evento: evento.data, categorias, comps };
}

function _exigirEstado(evento) {
    if (!ESTADOS.includes(evento.estado)) throw new Rechazo(`No se hacen cambios con el evento en estado "${evento.estado}".`);
}

function _categoria(datos, id, papel) {
    const categoria = datos.categorias.find(c => c.id === id);
    if (!categoria) throw new Rechazo('Esa categoría no es de este evento.', 400);
    if (categoria.conVotos) throw new Rechazo(`${papel} "${categoria.nombre}" ya tiene votos: no admite cambios.`);
    if (papel === 'La categoría de destino' && !categoria.abierta) throw new Rechazo(`"${categoria.nombre}" está cerrada o fusionada.`);
    return categoria;
}

function _fila(datos, competidorId) {
    const fila = datos.comps.find(c => c.id === competidorId);
    if (!fila) throw new Rechazo('Esa inscripción ya no existe. Recarga la página.', 400);
    return fila;
}

const _otrasCategorias = (datos, atletaId, salvo) => datos.comps
    .filter(c => c.atleta_id === atletaId && c.id !== salvo)
    .map(c => datos.categorias.find(x => x.id === c.evento_cat_id))
    .filter(Boolean);

function _motivos(datos, atleta, destino, origen) {
    const otras = _otrasCategorias(datos, atleta.id, origen?.id);
    if (otras.some(c => c.id === destino.id)) return ['Ya está inscrito en esta categoría.'];
    return [
        ...(destino.conVotos ? ['Ya tiene votos: no admite cambios.'] : []),
        ...motivosNoElegible(atleta, destino.ficha, otras.map(c => c.ficha))
    ];
}

const _comparteNumero = (datos, fila) => fila.numero_atleta != null
    && datos.comps.some(c => c.id !== fila.id && c.evento_cat_id === fila.evento_cat_id && c.numero_atleta === fila.numero_atleta);

// En parejas: quién está en la categoría, sin compañero y del otro sexo.
const _parejasLibres = (datos, categoriaId, atleta) => datos.comps.filter(c => c.evento_cat_id === categoriaId
    && c.atleta_id !== atleta.id
    && (!c.pareja_atleta_id || c.pareja_atleta_id === atleta.id)
    && !_comparteNumero(datos, c)
    && c.atletas?.sexo && c.atletas.sexo.toUpperCase() !== (atleta.sexo || '').toUpperCase());

function _pareja(datos, categoria, atleta, parejaId) {
    if (!parejaId) return null;
    if (!categoria.parejas) throw new Rechazo('Esa categoría no es de parejas.', 400);
    const pareja = _parejasLibres(datos, categoria.id, atleta).find(c => c.atleta_id === parejaId);
    if (!pareja) throw new Rechazo('Esa pareja ya no está disponible. Vuelve a elegirla.');
    return pareja;
}

const _siguienteNumero = (comps) => {
    const numeros = comps.map(c => c.numero_atleta).filter(Boolean);
    return numeros.length ? Math.max(...numeros) + 1 : null;
};

const _competidoresEn = (comps, categoriaId) => new Set(
    comps.filter(c => c.evento_cat_id === categoriaId && c.estatus_pesaje === 'aprobado').map(c => c.numero_atleta ?? c.id)
).size;

// Qué cambia en el show cuando una categoría gana o pierde competidores.
function _avisos(antes, despues, categorias) {
    const avisos = [];
    categorias.forEach(cat => {
        const [a, d] = [_competidoresEn(antes.comps, cat.id), _competidoresEn(despues, cat.id)];
        if (a === d) return;
        if (!d) avisos.push(`"${cat.nombre}" quedó sin competidores.`);
        else if (d === 1) avisos.push(`"${cat.nombre}" quedó con un solo competidor: no se vota.`);
        else if (a >= 2 && resolverFaseAutomatica(a) !== resolverFaseAutomatica(d)) {
            avisos.push(`"${cat.nombre}" pasa de ${NOMBRE_FASE[resolverFaseAutomatica(a)]} a ${NOMBRE_FASE[resolverFaseAutomatica(d)]} (${d} competidores).`);
        }
    });
    avisos.push('Vuelve a imprimir las boletas, el listado y el programa de las categorías que cambiaron.');
    return avisos;
}

async function _exigir(consulta) {
    const { error } = await consulta;
    if (error) throw error;
}

function _precios(evento, conOferta) {
    return {
        primera: (conOferta && evento.costo_oferta_primera) || evento.costo_primera_cat || 0,
        adicional: (conOferta && evento.costo_oferta_adicional) || evento.costo_adicional || 0
    };
}

// Al agregar o quitar: una inscripción paga como primera categoría y las demás como adicional.
async function _recalcularMontos(evento, filas, conOferta) {
    const { primera, adicional } = _precios(evento, conOferta);
    const enOrden = [...filas].sort((a, b) => Number(b.monto_total || 0) - Number(a.monto_total || 0));
    let total = 0;
    for (const [i, fila] of enOrden.entries()) {
        const monto = i ? adicional : primera;
        total += monto;
        if (Number(fila.monto_total) === monto && !!fila.uso_oferta === conOferta) continue;
        await _exigir(supabaseAdmin.from('competidores').update({ monto_total: monto, uso_oferta: conOferta }).eq('id', fila.id));
    }
    return total;
}

const _totalDe = (filas) => filas.reduce((s, f) => s + Number(f.monto_total || 0), 0);
const _textoTotal = (antes, despues) => ` Total del atleta en el evento: RD$ ${despues.toLocaleString('en-US')} (antes RD$ ${antes.toLocaleString('en-US')}).`;

// Quien estaba enlazado a este atleta en la categoría queda libre.
const _soltarPareja = (idEvento, categoriaId, atletaId) => _exigir(supabaseAdmin.from('competidores')
    .update({ pareja_atleta_id: null })
    .eq('id_evento', idEvento).eq('evento_cat_id', categoriaId).eq('pareja_atleta_id', atletaId));

const _borrarTop5 = (categoriaId, atletaId) => _exigir(supabaseAdmin.from('pre_seleccion_top5')
    .delete().eq('evento_cat_id', categoriaId).eq('atleta_id', atletaId));

const _responder = (res, error, donde) => {
    if (error instanceof Rechazo) return res.status(error.codigo).json({ estado: false, mensaje: error.message });
    console.error(`Error ${donde}:`, error.message);
    res.status(500).json({ estado: false, mensaje: error.message });
};

const verCambios = async (req, res) => {
    try {
        const { evento, categorias, comps } = await _datos(req.params.id);
        const porCategoria = {};
        comps.forEach(c => (porCategoria[c.evento_cat_id] ||= []).push(c));
        res.render('eventos/cambios', {
            evento,
            permitido: ESTADOS.includes(evento.estado),
            grupos: categorias.filter(c => porCategoria[c.id]).map(c => ({
                ...c,
                filas: porCategoria[c.id].sort((a, b) => (a.numero_atleta || 0) - (b.numero_atleta || 0))
            }))
        });
    } catch (error) {
        console.error('Error en cambios de categoría:', error.message);
        res.status(500).send('No se pudo abrir la página de cambios.');
    }
};

const buscarAtletas = async (req, res) => {
    const buscado = normalizarBusqueda(req.query.q);
    if (buscado.length < 3) return res.json({ atletas: [] });
    try {
        const atletas = await leerTodo(() => supabaseAdmin.from('atletas').select('id, nombre, idfdff, cedula').eq('estatus_afiliacion', 'habilitado'));
        const palabras = buscado.split(' ');
        res.json({
            atletas: atletas
                .filter(a => { const texto = normalizarBusqueda(`${a.nombre} ${a.cedula || ''} ${a.idfdff || ''}`); return palabras.every(p => texto.includes(p)); })
                .sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'))
                .slice(0, 20)
        });
    } catch (error) {
        console.error('Error buscando atletas:', error.message);
        res.status(500).json({ atletas: [] });
    }
};

async function _atleta(id) {
    const { data, error } = await supabaseAdmin.from('atletas').select(CAMPOS_ATLETA).eq('id', id).single();
    if (error) throw error;
    return data;
}

// A qué categorías puede ir una inscripción (competidorId) o puede agregarse un atleta (atletaId).
const categoriasElegibles = async (req, res) => {
    const { competidorId, atletaId } = req.query;
    try {
        const datos = await _datos(req.params.id);
        const fila = competidorId ? _fila(datos, competidorId) : null;
        const atleta = fila ? fila.atletas : await _atleta(atletaId);
        const origen = fila ? { id: fila.id } : null;
        res.json({
            estado: true,
            atleta: { nombre: atleta.nombre, idfdff: atleta.idfdff, sexo: atleta.sexo, peso: atleta.peso, estatura: atleta.estatura, fecha_nacimiento: atleta.fecha_nacimiento },
            actuales: _otrasCategorias(datos, atleta.id).map(c => c.nombre),
            categorias: datos.categorias.filter(c => c.abierta && c.id !== fila?.evento_cat_id).map(c => ({
                id: c.id,
                nombre: c.nombre,
                competidores: _competidoresEn(datos.comps, c.id),
                motivos: _motivos(datos, atleta, c, origen),
                parejas: c.parejas ? _parejasLibres(datos, c.id, atleta).map(p => ({ id: p.atleta_id, nombre: p.atletas.nombre, numero: p.numero_atleta })) : null
            }))
        });
    } catch (error) {
        _responder(res, error, 'listando categorías elegibles');
    }
};

const moverCategoria = async (req, res) => {
    const idEvento = req.params.id;
    const { competidorId, destinoId, parejaId } = req.body;
    try {
        const resultado = await enFila(async () => {
            const datos = await _datos(idEvento);
            _exigirEstado(datos.evento);
            const fila = _fila(datos, competidorId);
            const origen = _categoria(datos, fila.evento_cat_id, 'La categoría actual');
            const destino = _categoria(datos, destinoId, 'La categoría de destino');
            if (destino.id === origen.id) throw new Rechazo('Ya está en esa categoría.', 400);
            const motivos = _motivos(datos, fila.atletas, destino, { id: fila.id });
            if (motivos.length) throw new Rechazo('No es elegible:\n' + motivos.join('\n'));
            const pareja = _pareja(datos, destino, fila.atletas, parejaId);

            let numero = fila.numero_atleta;
            if (pareja?.numero_atleta != null) numero = pareja.numero_atleta;
            else if (_comparteNumero(datos, fila)) numero = _siguienteNumero(datos.comps);

            await _soltarPareja(idEvento, origen.id, fila.atleta_id);
            await _exigir(supabaseAdmin.from('competidores').update({
                evento_cat_id: destino.id,
                numero_atleta: numero,
                pareja_atleta_id: pareja?.atleta_id || null,
                clasificado_fase: true,
                fase_actual: 'inscripcion'
            }).eq('id', fila.id));
            if (pareja) await _exigir(supabaseAdmin.from('competidores').update({ pareja_atleta_id: fila.atleta_id }).eq('id', pareja.id));
            await _borrarTop5(origen.id, fila.atleta_id);

            const despues = datos.comps.map(c => c.id === fila.id ? { ...c, evento_cat_id: destino.id, numero_atleta: numero } : c);
            return {
                mensaje: `${fila.atletas.nombre} pasó a "${destino.nombre}"${numero ? ` con el número ${numero}` : ''}.`,
                avisos: _avisos(datos, despues, [origen, destino])
            };
        });
        res.json({ estado: true, ...resultado });
    } catch (error) {
        _responder(res, error, 'cambiando de categoría');
    }
};

const quitarDeCategoria = async (req, res) => {
    const idEvento = req.params.id;
    try {
        const resultado = await enFila(async () => {
            const datos = await _datos(idEvento);
            _exigirEstado(datos.evento);
            const fila = _fila(datos, req.body.competidorId);
            const origen = _categoria(datos, fila.evento_cat_id, 'La categoría actual');

            await _soltarPareja(idEvento, origen.id, fila.atleta_id);
            await _exigir(supabaseAdmin.from('competidores').delete().eq('id', fila.id));
            await _borrarTop5(origen.id, fila.atleta_id);
            const suyas = datos.comps.filter(c => c.atleta_id === fila.atleta_id);
            const total = await _recalcularMontos(datos.evento, suyas.filter(c => c.id !== fila.id), suyas.some(c => c.uso_oferta));

            return {
                mensaje: `${fila.atletas.nombre} salió de "${origen.nombre}". Los demás conservan su número.` + _textoTotal(_totalDe(suyas), total),
                avisos: _avisos(datos, datos.comps.filter(c => c.id !== fila.id), [origen])
            };
        });
        res.json({ estado: true, ...resultado });
    } catch (error) {
        _responder(res, error, 'quitando de la categoría');
    }
};

const agregarACategoria = async (req, res) => {
    const idEvento = req.params.id;
    const { atletaId, destinoId, parejaId } = req.body;
    try {
        const resultado = await enFila(async () => {
            const datos = await _datos(idEvento);
            _exigirEstado(datos.evento);
            const destino = _categoria(datos, destinoId, 'La categoría de destino');
            const atleta = await _atleta(atletaId);
            if (atleta.estatus_afiliacion !== 'habilitado') throw new Rechazo('El atleta no tiene la afiliación habilitada.');
            const motivos = _motivos(datos, atleta, destino, null);
            if (motivos.length) throw new Rechazo('No es elegible:\n' + motivos.join('\n'));
            const pareja = _pareja(datos, destino, atleta, parejaId);

            const previas = datos.comps.filter(c => c.atleta_id === atleta.id);
            const heredado = (campo) => previas.find(c => c[campo])?.[campo] || null;
            const { evento } = datos;
            const conOferta = !!(evento.fecha_limite_oferta && new Date() <= new Date(evento.fecha_limite_oferta)) || previas.some(c => c.uso_oferta);
            const { primera, adicional } = _precios(evento, conOferta);
            const monto = previas.length ? adicional : primera;
            const numero = pareja?.numero_atleta ?? _siguienteNumero(datos.comps);

            const nueva = {
                id_evento: idEvento,
                evento_cat_id: destino.id,
                atleta_id: atleta.id,
                numero_atleta: numero,
                pareja_atleta_id: pareja?.atleta_id || null,
                estatus_pesaje: 'aprobado',
                monto_total: monto,
                uso_oferta: conOferta,
                salida: 0,
                juez_id: res.locals.user?.id,
                musica_url: heredado('musica_url'),
                foto_atletica_url: heredado('foto_atletica_url'),
                url_comprobante_pago: heredado('url_comprobante_pago'),
                fecha_subida_pago: heredado('fecha_subida_pago')
            };
            await _exigir(supabaseAdmin.from('competidores').insert(nueva));
            if (pareja) await _exigir(supabaseAdmin.from('competidores').update({ pareja_atleta_id: atleta.id }).eq('id', pareja.id));
            const total = monto + await _recalcularMontos(evento, previas, conOferta);

            return {
                mensaje: `${atleta.nombre} entró en "${destino.nombre}"${numero ? ` con el número ${numero}` : ''}.` + _textoTotal(_totalDe(previas), total),
                avisos: _avisos(datos, [...datos.comps, { ...nueva, id: 'nueva' }], [destino])
            };
        });
        res.json({ estado: true, ...resultado });
    } catch (error) {
        _responder(res, error, 'agregando a la categoría');
    }
};

module.exports = { verCambios, buscarAtletas, categoriasElegibles, moverCategoria, quitarDeCategoria, agregarACategoria };
