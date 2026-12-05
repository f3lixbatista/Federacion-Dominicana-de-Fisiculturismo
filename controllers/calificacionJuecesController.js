const { supabaseAdmin } = require('../config/supabase');
const { leerTodo } = require('../services/consultasService');
const { panelesDelEvento } = require('../services/panelesService');
const { appCache } = require('../services/cache');
const { MIN_ATLETAS, BLOQUES, calificarEvento, resumenDeJuez } = require('../services/calificacionJuecesService');
const { armarBoletas } = require('./boletaController');

// Todos los jueces preguntan cada pocos segundos: el cálculo se comparte un momento.
const SEGUNDOS_EN_MEMORIA = 10;
const claveCache = (idEvento) => 'calificacion:' + idEvento;
const COLUMNA_INEXISTENTE = '42703';
const TABLA_INEXISTENTE = ['42P01', 'PGRST205'];

// { clave de la mesa: fecha de envío }; null mientras no se haya corrido la migración 015.
async function _enviadas(idEvento) {
    const { data, error } = await supabaseAdmin.from('eventos').select('calificaciones_enviadas').eq('id', idEvento).single();
    if (error?.code === COLUMNA_INEXISTENTE) return null;
    if (error) throw error;
    return data.calificaciones_enviadas || {};
}

async function _calcular(idEvento) {
    const clave = claveCache(idEvento);
    const guardado = appCache.get(clave);
    if (guardado) return guardado;

    const [evento, cats, competidores, votos, paneles, enviadas] = await Promise.all([
        supabaseAdmin.from('eventos').select('id, nombre, estado, cronograma_mc').eq('id', idEvento).single(),
        supabaseAdmin.from('eventos_categorias')
            .select('id, orden_secuencia_categoria, estatus_logistica, categorias(nombre, disciplina, modalidad, division)')
            .eq('evento_id', idEvento)
            .order('orden_secuencia_categoria', { ascending: true }),
        leerTodo(() => supabaseAdmin.from('competidores')
            .select('id, evento_cat_id, atleta_id, numero_atleta, posicion_final, es_ganador_absoluto, clasificado_fase, fase_actual, atletas(nombre)')
            .eq('id_evento', idEvento)
            .eq('estatus_pesaje', 'aprobado')),
        leerTodo(() => supabaseAdmin.from('votaciones_jueces')
            .select('id, evento_cat_id, atleta_id, juez_id, posicion_asignada, panel_id, fase_competencia')
            .eq('id_evento', idEvento)),
        panelesDelEvento(idEvento),
        _enviadas(idEvento)
    ]);
    const error = evento.error || cats.error;
    if (error) throw error;

    const boletas = armarBoletas(cats.data, competidores, evento.data.cronograma_mc || []);
    const nombres = new Map(paneles.flatMap(p => p.jueces.map(j => [j.id, j.nombre])));
    const resultado = {
        evento: evento.data,
        nombres,
        enviadas,
        mesas: calificarEvento({ eventosCategorias: cats.data, competidores, votos, paneles, boletas })
    };
    appCache.set(clave, resultado, SEGUNDOS_EN_MEMORIA);
    return resultado;
}

// Notas de un conjunto de categorías: quien juzgó menos de un tercio de sus rondas queda aparte.
function _corte(categorias, nombres) {
    const totalRondas = categorias.reduce((s, m) => s + m.rondas.length, 0);
    const jueces = [...new Set(categorias.flatMap(m => [...m.porJuez.keys()]))]
        .map(id => {
            const resumen = resumenDeJuez(categorias, id);
            return { id, nombre: nombres.get(id) || 'Juez', ...resumen, pocaMuestra: resumen.rondas * 3 < totalRondas };
        })
        .sort((a, b) => a.pocaMuestra - b.pocaMuestra || b.general.nota - a.general.nota);
    const bloques = BLOQUES.concat(categorias.some(m => m.bloque === 'Otras') ? ['Otras'] : []);
    return { categorias, jueces, totalRondas, bloques };
}

// Lo que el juez ya marcó con «Visto»; null mientras no se haya corrido la migración 016.
async function _vistas(idEvento, juez) {
    const { data, error } = await supabaseAdmin.from('calificaciones_vistas').select('clave').eq('evento_id', idEvento).eq('juez_id', juez);
    if (TABLA_INEXISTENTE.includes(error?.code)) return null;
    if (error) throw error;
    return data.map(v => v.clave);
}

const entregadas = (mesas, enviadas, juez) => mesas.filter(m => m.oficializada && enviadas?.[m.clave] && m.porJuez.has(juez));

const puedeEnviar = (user) => ['admin', 'estadistico'].includes(user?.role);
const porEnviar = (mesas, enviadas) => mesas.filter(m => m.oficializada && m.porJuez.size && !enviadas?.[m.clave]);

// Registro para estadísticos y ejecutivos: solo categorías oficializadas.
const verCalificacionJueces = async (req, res) => {
    try {
        const { evento, nombres, mesas, enviadas } = await _calcular(req.params.idEvento);
        const oficiales = mesas.filter(m => m.oficializada && m.porJuez.size);

        res.render('estadisticas/calificacion_jueces', {
            evento,
            todas: _corte(oficiales, nombres),
            grandes: _corte(oficiales.filter(m => m.grande), nombres),
            pendientes: mesas.filter(m => !m.oficializada).map(m => m.titulo),
            minimo: MIN_ATLETAS,
            entrega: {
                disponible: enviadas !== null,
                puedeEnviar: puedeEnviar(res.locals.user),
                enviadas: enviadas || {},
                porEnviar: porEnviar(mesas, enviadas).map(m => m.titulo)
            }
        });
    } catch (error) {
        console.error('Error calculando la calificación de jueces:', error.message);
        res.status(500).send('No se pudo calcular la calificación. Recarga la página.');
    }
};

// El estadístico decide cuándo salen: se envía lo oficializado que falte.
const enviarCalificaciones = async (req, res) => {
    const { idEvento } = req.params;
    try {
        appCache.del(claveCache(idEvento));
        const { mesas, enviadas } = await _calcular(idEvento);
        if (enviadas === null) return res.status(409).json({ estado: false, mensaje: 'Falta correr la migración 015 en la base de datos.' });
        const nuevas = porEnviar(mesas, enviadas);
        if (!nuevas.length) return res.status(409).json({ estado: false, mensaje: 'No hay categorías oficializadas sin enviar.' });

        const ahora = new Date().toISOString();
        const { error } = await supabaseAdmin.from('eventos')
            .update({ calificaciones_enviadas: { ...enviadas, ...Object.fromEntries(nuevas.map(m => [m.clave, ahora])) } })
            .eq('id', idEvento);
        if (error) throw error;
        appCache.del(claveCache(idEvento));
        res.json({ estado: true, mensaje: nuevas.length === 1 ? 'Se envió 1 categoría a los jueces.' : `Se enviaron ${nuevas.length} categorías a los jueces.` });
    } catch (error) {
        console.error('Error enviando calificaciones:', error.message);
        res.status(500).json({ estado: false, mensaje: 'No se pudieron enviar. Intenta de nuevo.' });
    }
};

const _puestoPanel = ([desde, hasta]) => desde === hasta ? `${desde}°` : `${desde}°–${hasta}°`;

// Lo que ve un juez: solo lo suyo, y solo lo que el estadístico ya envió.
const misCalificaciones = async (req, res) => {
    try {
        const juez = res.locals.user.id;
        const { mesas, enviadas } = await _calcular(req.params.id);
        const mias = entregadas(mesas, enviadas, juez);
        const vistas = await _vistas(req.params.id, juez);
        const corte = (titulo, lista) => {
            const resumen = resumenDeJuez(lista, juez);
            return {
                titulo,
                general: resumen.general.nota,
                bloques: Object.entries(resumen.bloques).filter(([, t]) => t.nota != null).map(([nombre, t]) => ({ nombre, nota: t.nota })),
                claves: lista.map(m => m.clave)
            };
        };

        res.json({
            vistas,
            completo: mias.length > 0 && mesas.every(m => enviadas[m.clave] || (m.oficializada && !m.porJuez.size)),
            cortes: [corte('Todas las categorías', mias), corte(`Categorías de ${MIN_ATLETAS} o más atletas`, mias.filter(m => m.grande))]
                .filter(c => c.claves.length),
            categorias: mias.map(m => ({
                clave: m.clave,
                titulo: m.titulo,
                bloque: m.bloque,
                atletas: m.atletas,
                nota: m.porJuez.get(juez).nota,
                puntos: m.porJuez.get(juez).puntos,
                maximo: m.porJuez.get(juez).maximo,
                rondas: m.rondas.filter(r => r.jueces.has(juez)).map(r => {
                    const suyo = r.jueces.get(juez);
                    return {
                        etiqueta: r.etiqueta,
                        tipo: suyo.tipo,
                        cupo: suyo.cupo || null,
                        puntos: suyo.puntos,
                        maximo: suyo.maximo,
                        filas: [...suyo.filas]
                            .sort((a, b) => a.panel[0] - b.panel[0] || a.dorsal - b.dorsal)
                            .map(f => ({
                                dorsal: f.dorsal, nombre: m.nombres.get(f.dorsal) || '', puesto: f.puesto,
                                panel: _puestoPanel(f.panel), puntos: f.puntos, campeon: !!f.campeon
                            }))
                    };
                })
            }))
        });
    } catch (error) {
        console.error('Error consultando la calificación del juez:', error.message);
        res.status(500).json({ categorias: [] });
    }
};

// El «Visto» queda en la cuenta del juez, no solo en el equipo donde lo pulsó.
const marcarVistas = async (req, res) => {
    try {
        const juez = res.locals.user.id;
        const { mesas, enviadas } = await _calcular(req.params.id);
        const recibidas = new Set(entregadas(mesas, enviadas, juez).map(m => m.clave));
        const claves = [...new Set([].concat(req.body.claves || []))].filter(c => recibidas.has(c) || /^resumen:\d{1,3}$/.test(c));
        if (!claves.length) return res.status(400).json({ estado: false });

        const { error } = await supabaseAdmin.from('calificaciones_vistas')
            .upsert(claves.map(clave => ({ evento_id: req.params.id, juez_id: juez, clave })), { onConflict: 'evento_id,juez_id,clave', ignoreDuplicates: true });
        if (TABLA_INEXISTENTE.includes(error?.code)) return res.status(409).json({ estado: false });
        if (error) throw error;
        res.json({ estado: true });
    } catch (error) {
        console.error('Error guardando el visto del juez:', error.message);
        res.status(500).json({ estado: false });
    }
};

module.exports = { verCalificacionJueces, enviarCalificaciones, misCalificaciones, marcarVistas };
