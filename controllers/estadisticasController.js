const { supabase, supabaseAdmin } = require('../config/supabase');
const QRCode = require('qrcode');
const votingService = require('../services/votingService');
const { tienePermiso } = require('../services/permisosService');
const { panelesDelEvento, elegirPanel, votosFueraDelPanel, soloJuzga } = require('../services/panelesService');
const { unirPorDorsal } = require('../services/dorsalService');
const { normalizarNombre } = require('../services/textoService');
const { certificadosAbsolutos } = require('./absolutosController');
const { ordenarPorSalida, categoriaActualDelEvento } = require('../services/ordenSalidaService');
const { ordenarTop5, corteTop5 } = require('../services/top5Service');
const {
    leerDesempate, estadoDesempates, puntosDeRonda,
    sincronizarDesempates, bloqueoPorDesempate, limpiarDesempates
} = require('../services/desempateService');
const { leerTodo } = require('../services/consultasService');
const { FASES, ultimaFaseVotada, desempatesVotados, calcularRonda } = require('../services/rondasService');

const conNombre = (eventosCategorias) => eventosCategorias.map(c => ({ ...c, nombre: c.categorias?.nombre }));
const COMPETENCIA_CERRADA = ['finalizado', 'cerrado'];

const listarEstadisticas = async (req, res) => {
    // Redirigimos a eventos ya que la gestión ahora es por evento individual
    // y se accede a través del Dashboard de cada competencia.
    res.redirect('/eventos/competencias');
};

const verCalculosEvento = async (req, res) => {
    const id = req.params.id;
    try {     
        const { data: datosEvento, error: errEvento } = await supabaseAdmin
            .from('eventos')
            .select('*')
            .eq('id', id)
            .single();

        if (errEvento) throw errEvento;

        const { data: competidores } = await supabaseAdmin
            .from('competidores')
            .select('*')
            .eq('id_evento', id);

        if (datosEvento) {
            datosEvento.Competidor = competidores || [];
        }

        res.render('calculos', { datos: datosEvento, error: false });       
    } catch (error) {       
        console.error(error);
        res.render('calculos', { error: true, mensaje: "No encontrado" });
    }
};

const calcularPosiciones = async (req, res) => {
    const { id, catId } = req.params;
    const { fase = 'final' } = req.body;

    try {
        const { data: votos, error: votosError } = await supabaseAdmin
            .from('votaciones_jueces')
            .select('atleta_id, posicion_asignada')
            .eq('id_evento', id)
            .eq('evento_cat_id', catId)
            .eq('fase_competencia', fase);

        if (votosError) throw votosError;

        const votosAgrupados = votos.reduce((acc, voto) => {
            if (!acc[voto.atleta_id]) acc[voto.atleta_id] = [];
            acc[voto.atleta_id].push(voto.posicion_asignada);
            return acc;
        }, {});

        const resultados = votingService.calcularPosicionesFinales(votosAgrupados);

        const atletasIds = resultados.map(r => r.atleta_id);
        
        // Obtener nombres de atletas y sus dorsales para esta categoría específica
        const { data: competidoresData, error: competidoresError } = await supabaseAdmin
            .from('competidores')
            .select(`
                atleta_id,
                numero_atleta,
                atletas ( nombre )
            `)
            .in('atleta_id', atletasIds)
            .eq('evento_cat_id', catId); // Filtrar por la categoría actual

        if (competidoresError) throw competidoresError;

        const atletasMap = (competidoresData || []).reduce((acc, comp) => {
            acc[comp.atleta_id] = {
                nombre: comp.atletas?.nombre || 'Desconocido',
                dorsal: comp.numero_atleta || 'N/A'
            };
            return acc;
        }, {});

        const resultadosParaPremiacion = resultados.map(r => ({
            atleta_id: r.atleta_id,
            atleta_nombre: atletasMap[r.atleta_id]?.nombre || 'Desconocido',
            dorsal: atletasMap[r.atleta_id]?.dorsal || 'N/A', // Añadimos el dorsal
            puntos: r.puntos,
            votos_originales: r.votosOriginales,
            posicion: r.lugarSugerido, // Mapeamos lugar_sugerido a posicion para la función de premiación
            empate: r.empateDetectado,
            lugar_sugerido: r.lugarSugerido // Mantenemos el original por si se necesita
        }));

        // Preparamos los resultados para la premiación (line-up y podio)
        const { lineup, podio } = prepararPremiacion(resultadosParaPremiacion);

        res.json({ estado: true, resultados: resultadosParaPremiacion, lineup, podio });
    } catch (error) {
        console.error('Error calculando posiciones oficiales:', error.message);
        res.status(500).json({ estado: false, mensaje: error.message });
    }
};

// Las categorías que tienen algo que ver en la mesa, en orden de salida.
function categoriasDeMesa({ categorias, competidores, votos, cronograma, cola }) {
    const conAtletas = new Set(competidores.map(c => c.evento_cat_id));
    const conVotos = new Set(votos.map(v => v.evento_cat_id));
    const oficiales = new Set(competidores.filter(c => c.posicion_final != null).map(c => c.evento_cat_id));
    const enCola = new Set((cola || []).map(c => c.evento_cat_id));
    const visibles = categorias.filter(c => conVotos.has(c.id) || (c.estatus_logistica !== 'cerrada' && conAtletas.has(c.id)));
    return ordenarPorSalida(conNombre(visibles), cronograma)
        .map(c => ({ id: c.id, nombre: c.nombre, oficial: oficiales.has(c.id), conVotos: conVotos.has(c.id), enCola: enCola.has(c.id) }));
}

async function datosDeMesa(idEvento) {
    const [evento, categorias, competidores] = await Promise.all([
        supabaseAdmin.from('eventos').select('estado, cronograma_mc, cola_estadisticas_pendiente').eq('id', idEvento).single(),
        supabaseAdmin.from('eventos_categorias')
            .select('id, orden_secuencia_categoria, estatus_logistica, categorias(nombre)')
            .eq('evento_id', idEvento)
            .order('orden_secuencia_categoria', { ascending: true }),
        leerTodo(() => supabaseAdmin.from('competidores')
            .select('id, evento_cat_id, atleta_id, numero_atleta, posicion_final, puntos_totales, clasificado_fase, fase_actual, atletas(nombre)')
            .eq('id_evento', idEvento)
            .eq('estatus_pesaje', 'aprobado'))
    ]);
    const error = evento.error || categorias.error;
    if (error) throw error;
    const ids = categorias.data.map(c => c.id);
    const votos = ids.length
        ? await leerTodo(() => supabaseAdmin.from('votaciones_jueces')
            .select('id, evento_cat_id, atleta_id, juez_id, posicion_asignada, panel_id, fase_competencia')
            .in('evento_cat_id', ids))
        : [];
    return { evento: evento.data, categorias: categorias.data, competidores, votos };
}

// La mesa técnica: se opera la categoría y fase elegidas y se auditan las demás rondas.
const verMesaComputo = async (req, res) => {
    const { eventoCatId } = req.params;
    const { fase = 'auto' } = req.query; // eliminatoria, semifinal, final_r1, final_r2
    try {
        const { data: categoriaRel, error: errCat } = await supabaseAdmin
            .from('eventos_categorias')
            .select('evento_id, categorias(nombre)')
            .eq('id', eventoCatId)
            .single();
        if (errCat) throw errCat;
        const idEvento = categoriaRel.evento_id;

        const [{ evento, categorias, competidores, votos }, paneles] = await Promise.all([datosDeMesa(idEvento), panelesDelEvento(idEvento)]);
        if (soloJuzga(res.locals.user, paneles)) {
            return res.status(403).render('404', { titulo: 'Acceso Denegado', descripcion: 'Quien juzga no ve los votos de los demás jueces.' });
        }
        const cerrada = COMPETENCIA_CERRADA.includes(evento.estado);
        const soloLectura = cerrada || !tienePermiso(res.locals.user?.role, 'computo', 'editar');

        const filas = competidores.filter(c => c.evento_cat_id === eventoCatId)
            .sort((a, b) => (a.numero_atleta || 0) - (b.numero_atleta || 0));
        const todos = unirPorDorsal(filas);
        // Hay finalistas marcados cuando alguien de la categoría quedó fuera.
        const finalistas = todos.some(a => a.clasificado_fase === false) ? todos.filter(a => a.clasificado_fase !== false) : [];
        const votosCat = votos.filter(v => v.evento_cat_id === eventoCatId);

        // Sin fase elegida: la que toca por cantidad de atletas, o una posterior si ya tiene votos.
        let faseTrabajo = fase;
        if (fase === 'auto') {
            const esperada = finalistas.length ? 'final_r1' : votingService.resolverFaseAutomatica(todos.length);
            const votada = ultimaFaseVotada(votosCat);
            faseTrabajo = votada && (soloLectura || FASES.indexOf(votada) > FASES.indexOf(esperada)) ? votada : esperada;
        }
        const atletas = faseTrabajo.startsWith('final') && finalistas.length ? finalistas : todos;
        const votosEmitidos = votosCat.filter(v => v.fase_competencia === faseTrabajo);

        const panel = elegirPanel(paneles, { pedido: req.query.panel, preferido: req.query.prefer, votos: votosEmitidos });
        // El desempate del absoluto se maneja en su propia mesa.
        const desempates = faseTrabajo === 'absoluto' ? [] : estadoDesempates({ fase: faseTrabajo, filas, votos: votosCat, jueces: panel?.jueces })
            .map(d => ({ ...d, boletaId: `${eventoCatId}:${d.codigo}` }));
        const pedidos = new Set(desempates.map(d => d.codigo));
        const decididos = desempatesVotados(faseTrabajo, todos, votosCat).filter(d => !pedidos.has(d.codigo));

        // Los puntos de la ronda 1 salen de sus votos: lo guardado ya incluye la ronda 2 si se oficializó.
        const votosR1 = votosCat.filter(v => v.fase_competencia === 'final_r1');
        const puntosR1 = faseTrabajo === 'final_r2' && votosR1.length
            ? puntosDeRonda({ fase: 'final_r1', filas, votos: votosR1, jueces: (elegirPanel(paneles, { votos: votosR1 })?.jueces || []).map(j => j.id) })
            : null;

        // Preparar mapa de votos para la vista unificada
        const mapaVotos = {};
        const porIntegrante = {};
        atletas.forEach(a => {
            mapaVotos[a.atleta_id] = {};
            a.miembros.forEach(m => { porIntegrante[m.atleta_id] = mapaVotos[a.atleta_id]; });
        });
        votosEmitidos.forEach(v => { if (porIntegrante[v.atleta_id]) porIntegrante[v.atleta_id][v.juez_id] = v.posicion_asignada; });

        const lista = categoriasDeMesa({ categorias, competidores, votos, cronograma: evento.cronograma_mc, cola: evento.cola_estadisticas_pendiente });
        const otrasRondas = FASES.filter(x => x !== faseTrabajo && votosCat.some(v => v.fase_competencia === x))
            .map(x => calcularRonda({ fase: x, atletas: todos, filas, votos: votosCat, paneles }));

        res.render('estadisticas/computo', {
            eventoId: idEvento,
            catRelId: eventoCatId,
            categoriaNombre: categoriaRel?.categorias?.nombre,
            jueces: panel?.jueces || [],
            paneles,
            panelActivo: panel,
            votosFuera: votosFueraDelPanel(panel, votosEmitidos),
            desempates,
            decididos,
            finalistas: finalistas.map(a => a.numero_atleta),
            atletas: atletas.map(a => ({
                id: a.atleta_id, dorsal: a.numero_atleta, nombre: a.atletas?.nombre || '—',
                puntos_r1: (puntosR1 ? puntosR1[a.numero_atleta] : a.puntos_totales) || 0,
                oficial: a.posicion_final || null
            })),
            mapaVotos,
            faseTrabajo,
            categorias: lista,
            otrasRondas,
            soloLectura,
            cerrado: cerrada,
            colaPendiente: (evento.cola_estadisticas_pendiente || []).length
        });
    } catch (error) {
        console.error('Error cargando la mesa de cómputo:', error.message);
        res.status(500).send('Error: ' + error.message);
    }
};

// El voto digitado pasa por el servidor: RLS rechaza la escritura directa del estadístico.
const guardarVoto = async (req, res) => {
    const { eventoCatId, juezId, atletaId, posicion, fase, panelId } = req.body;
    const lugar = Number(posicion);
    if (!eventoCatId || !juezId || !atletaId || !Number.isInteger(lugar) || lugar < 1
        || (![...FASES, 'absoluto'].includes(fase) && !leerDesempate(fase))) {
        return res.status(400).json({ estado: false, mensaje: 'Voto incompleto o no válido.' });
    }

    try {
        const { data: competidor, error: errComp } = await supabaseAdmin
            .from('competidores').select('id_evento, numero_atleta')
            .eq('evento_cat_id', eventoCatId).eq('atleta_id', atletaId).limit(1);
        if (errComp) throw errComp;
        if (!competidor.length) return res.status(400).json({ estado: false, mensaje: 'El atleta no está en esta categoría.' });

        let integrantes = [atletaId];
        if (competidor[0].numero_atleta != null) {
            const { data: pareja, error: errPareja } = await supabaseAdmin
                .from('competidores').select('atleta_id')
                .eq('evento_cat_id', eventoCatId).eq('numero_atleta', competidor[0].numero_atleta);
            if (errPareja) throw errPareja;
            integrantes = pareja.map(p => p.atleta_id);
        }

        const { error } = await supabaseAdmin.from('votaciones_jueces').upsert(integrantes.map(id => ({
            id_evento: competidor[0].id_evento,
            evento_cat_id: eventoCatId,
            juez_id: juezId,
            atleta_id: id,
            posicion_asignada: lugar,
            fase_competencia: fase,
            ...(panelId ? { panel_id: panelId } : {})
        })), { onConflict: 'evento_cat_id,juez_id,atleta_id,fase_competencia' });
        if (error) throw error;

        const nuevos = await sincronizarDesempates(eventoCatId, fase);
        res.json({ estado: true, desempateNuevo: nuevos > 0 });
    } catch (error) {
        console.error('Error guardando voto:', error.message);
        res.status(500).json({ estado: false, mensaje: error.message });
    }
};

const oficializarCategoria = async (req, res) => {
    const { eventoCatId, resultados, fase } = req.body;

    if (!['final_r1', 'final_r2'].includes(fase)) {
        return res.status(400).json({
            estado: false,
            mensaje: `No se puede oficializar en fase "${fase || 'desconocida'}". Solo se oficializan resultados en Final Ronda 1 o Ronda 2 — cambie el selector de fase a la ronda final correspondiente antes de oficializar.`
        });
    }

    try {
        const { data: filas, error: errFilas } = await supabaseAdmin
            .from('competidores').select('atleta_id, numero_atleta').eq('evento_cat_id', eventoCatId);
        if (errFilas) throw errFilas;
        const dorsalDe = new Map(filas.map(f => [f.atleta_id, f.numero_atleta]));
        const bloqueo = await bloqueoPorDesempate({ fase, eventoCatId, posiciones: new Map(resultados.map(r => [dorsalDe.get(r.atleta_id), Number(r.posicion)])) });
        if (bloqueo) return res.status(409).json({ estado: false, mensaje: bloqueo });

        // El Juez Estadístico envía la posición final (sea la sugerida o la manual)
        const updates = resultados.map(resAtleta => {
            const consulta = supabaseAdmin
                .from('competidores')
                .update({ posicion_final: resAtleta.posicion, puntos_totales: resAtleta.puntos })
                .eq('evento_cat_id', eventoCatId);
            const dorsal = dorsalDe.get(resAtleta.atleta_id);
            return dorsal != null ? consulta.eq('numero_atleta', dorsal) : consulta.eq('atleta_id', resAtleta.atleta_id);
        });

        const finalResults = await Promise.all(updates);
        const errors = finalResults.filter(r => r.error);
        
        if (errors.length > 0) throw new Error("Algunos resultados no pudieron actualizarse.");
        await limpiarDesempates([eventoCatId], FASES);

        res.json({ estado: true, mensaje: "Categoría oficializada. Resultados publicados." });
    } catch (error) {
        res.status(500).json({ estado: false, mensaje: error.message });
    }
};

function prepararPremiacion(resultados) {
    // 1. Orden ascendente por dorsal para el "Line-up" inicial
    const lineup = [...resultados].sort((a, b) => (a.dorsal || 0) - (b.dorsal || 0));
    
    // 2. Orden descendente por posición (6°, 5°, 4°... hasta el 1°) para el micrófono
    const podio = [...resultados].sort((a, b) => (parseInt(b.posicion) || 999) - (parseInt(a.posicion) || 999));
    
    return { lineup, podio };
}

const imprimirBoletas = async (req, res) => {
    const { idEvento } = req.params;
    try {
        const { data: categorias, error } = await supabaseAdmin
            .from('eventos_categorias')
            .select('id, orden_secuencia_categoria, categorias(nombre, modalidad), competidores(numero_atleta, atletas(nombre))')
            .eq('evento_id', idEvento)
            .eq('competidores.estatus_pesaje', 'aprobado')
            .neq('estatus_logistica', 'cerrada')
            .order('orden_secuencia_categoria', { ascending: true });

        if (error) throw error;
        const { data: evento, error: errEv } = await supabaseAdmin
            .from('eventos').select('nombre, cronograma_mc').eq('id', idEvento).single();
        if (errEv) throw errEv;
        const enSalida = ordenarPorSalida(conNombre(categorias), evento.cronograma_mc);
        res.render('estadisticas/print_boletas', { categorias: enSalida.map(c => ({ ...c, competidores: unirPorDorsal(c.competidores) })).filter(c => c.competidores.length > 1), evento });
    } catch (e) {
        res.redirect('/eventos');
    }
};

const verPresidenteMesa = async (req, res) => {
    const { eventoCatId } = req.params;
    const { fase: faseParam } = req.query;
    try {
        const { data: catRel } = await supabaseAdmin
            .from('eventos_categorias')
            .select('*, categorias(nombre), eventos(id, nombre)')
            .eq('id', eventoCatId)
            .single();

        if (!catRel) throw new Error('Categoría no encontrada');

        const { filas: competidores, atletas: top5, empateEnCorte, sugeridos } = await _top5(eventoCatId);

        const total = top5.length;
        const faseActual = faseParam || votingService.resolverFaseAutomatica(total);
        const requiereTop5 = total > 7;
        const limiteClasificacion = faseActual === 'eliminatoria' ? 15 : 6;

        const { data: votosFase } = await supabaseAdmin
            .from('votaciones_jueces')
            .select('juez_id, panel_id')
            .eq('evento_cat_id', eventoCatId)
            .eq('fase_competencia', faseActual);
        const panel = elegirPanel(await panelesDelEvento(catRel.evento_id), { pedido: req.query.panel, votos: votosFase || [] });
        const jueces = panel?.jueces || [];

        res.render('estadisticas/presidente_mesa', {
            catId: eventoCatId,
            eventoId: catRel.evento_id,
            categoriaNombre: catRel.categorias?.nombre,
            eventoNombre: catRel.eventos?.nombre,
            competidores: competidores.map(c => ({
                atleta_id: c.atleta_id,
                dorsal: c.numero_atleta,
                nombre: c.atletas?.nombre,
                provincia: c.atletas?.provincia
            })),
            faseActual,
            requiereTop5,
            limiteClasificacion,
            totalJueces: jueces.length,
            puedeMesa: tienePermiso(res.locals.user?.role, 'computo', 'editar'),
            top5,
            empateEnCorte,
            sugeridos
        });
    } catch (error) {
        console.error("Error en panel presidente mesa:", error.message);
        res.redirect('/eventos/competencias');
    }
};

async function _top5(eventoCatId) {
    const [filas, marcas] = await Promise.all([
        supabaseAdmin.from('competidores')
            .select('atleta_id, numero_atleta, foto_atletica_url, atletas(nombre, provincia)')
            .eq('evento_cat_id', eventoCatId)
            .eq('estatus_pesaje', 'aprobado')
            .order('numero_atleta', { ascending: true }),
        supabaseAdmin.from('pre_seleccion_top5').select('atleta_id, juez_id').eq('evento_cat_id', eventoCatId)
    ]);
    const error = filas.error || marcas.error;
    if (error) throw error;
    const atletas = ordenarTop5(filas.data, marcas.data);
    const { empateEnCorte, sugeridos } = corteTop5(atletas);
    return { filas: filas.data, atletas, empateEnCorte, sugeridos: sugeridos.map(a => a.dorsal).sort((a, b) => a - b) };
}

const obtenerTop5 = async (req, res) => {
    try {
        const { atletas, empateEnCorte, sugeridos } = await _top5(req.params.eventoCatId);
        res.json({ atletas, empateEnCorte, sugeridos });
    } catch (error) {
        console.error('Error leyendo Top 5:', error.message);
        res.status(500).json({ atletas: [], empateEnCorte: false });
    }
};

// Vista para que los jueces marquen su Top 5 en comparación
const verComparacionJuez = async (req, res) => {
    const { eventoCatId } = req.params;
    const { fase } = req.query;
    const juezId = res.locals.user?.id;
    try {
        const { data: catRel } = await supabaseAdmin
            .from('eventos_categorias')
            .select('evento_id, categorias(nombre)')
            .eq('id', eventoCatId)
            .single();

        const { data: competidores } = await supabaseAdmin
            .from('competidores')
            .select('atleta_id, numero_atleta, foto_atletica_url, atletas(nombre)')
            .eq('evento_cat_id', eventoCatId)
            .order('numero_atleta', { ascending: true });

        const total = (competidores || []).length;
        const faseActual = fase || votingService.resolverFaseAutomatica(total);

        // Selección previa de este juez
        const { data: miSeleccion } = await supabaseAdmin
            .from('pre_seleccion_top5')
            .select('atleta_id')
            .eq('evento_cat_id', eventoCatId)
            .eq('juez_id', juezId);

        const misSeleccionados = (miSeleccion || []).map(v => v.atleta_id);

        res.render('estadisticas/comparacion_juez', {
            catId: eventoCatId,
            categoriaNombre: catRel?.categorias?.nombre,
            faseActual,
            competidores: (competidores || []).map(c => ({
                atleta_id: c.atleta_id,
                dorsal: c.numero_atleta,
                nombre: c.atletas?.nombre,
                foto_url: c.foto_atletica_url,
                seleccionado: misSeleccionados.includes(c.atleta_id)
            }))
        });
    } catch (e) {
        res.status(500).send('Error: ' + e.message);
    }
};

// Guardar la selección Top 5 de un juez
const guardarTop5 = async (req, res) => {
    const { eventoCatId, atletaIds } = req.body;
    const juezId = res.locals.user?.id;
    if (!juezId) return res.status(401).json({ ok: false, mensaje: 'No autenticado' });
    if (!Array.isArray(atletaIds) || atletaIds.length > 5)
        return res.status(400).json({ ok: false, mensaje: 'Máximo 5 atletas permitidos' });

    try {
        const borrado = await supabaseAdmin
            .from('pre_seleccion_top5')
            .delete()
            .eq('evento_cat_id', eventoCatId)
            .eq('juez_id', juezId);
        if (borrado.error) throw borrado.error;

        if (atletaIds.length > 0) {
            const { error } = await supabaseAdmin.from('pre_seleccion_top5').insert(
                atletaIds.map(atleta_id => ({ evento_cat_id: eventoCatId, juez_id: juezId, atleta_id }))
            );
            if (error) throw error;
        }
        res.json({ ok: true, guardados: atletaIds.length });
    } catch (e) {
        res.status(500).json({ ok: false, mensaje: e.message });
    }
};

// Marca quiénes pasan de la semifinal a la final (por dorsal: en parejas pasan los dos).
const marcarFinalistas = async (req, res) => {
    const { eventoCatId } = req.body;
    const dorsales = [...new Set([].concat(req.body.dorsales || []).map(Number))];
    try {
        const { data: filas, error } = await supabaseAdmin
            .from('competidores').select('id, id_evento, numero_atleta')
            .eq('evento_cat_id', eventoCatId).eq('estatus_pesaje', 'aprobado');
        if (error) throw error;
        const existentes = new Set(filas.map(f => f.numero_atleta));
        if (!dorsales.length || dorsales.length > 6 || dorsales.some(d => !existentes.has(d))) {
            return res.status(400).json({ estado: false, mensaje: 'Marca entre 1 y 6 dorsales de esta categoría.' });
        }
        for (const fase of ['eliminatoria', 'semifinal']) {
            const bloqueo = await bloqueoPorDesempate({ fase, eventoCatId, pasan: fase === 'semifinal' ? new Set(dorsales) : null });
            if (bloqueo) return res.status(409).json({ estado: false, mensaje: bloqueo });
        }
        const pasan = filas.filter(f => dorsales.includes(f.numero_atleta)).map(f => f.id);
        const fuera = filas.filter(f => !dorsales.includes(f.numero_atleta)).map(f => f.id);
        for (const [ids, valor] of [[pasan, true], [fuera, false]]) {
            if (!ids.length) continue;
            const r = await supabaseAdmin.from('competidores').update({ clasificado_fase: valor }).in('id', ids);
            if (r.error) throw r.error;
        }
        await limpiarDesempates([eventoCatId], ['eliminatoria', 'semifinal']);
        res.json({ estado: true, mensaje: 'Finalistas marcados: ' + dorsales.sort((a, b) => a - b).join(', ') });
    } catch (error) {
        console.error('Error marcando finalistas:', error.message);
        res.status(500).json({ estado: false, mensaje: error.message });
    }
};

// El presidente llama a tarima a los elegidos. Va por el servidor porque el navegador no puede escribir
// en eventos, y sin votos: eso solo lo ven estadística y el presidente.
const llamarTop5 = async (req, res) => {
    const { eventoCatId, soloSugeridos } = req.body;
    try {
        const [cat, { atletas }] = await Promise.all([
            supabaseAdmin.from('eventos_categorias').select('evento_id, categorias(nombre)').eq('id', eventoCatId).single(),
            _top5(eventoCatId)
        ]);
        if (cat.error) throw cat.error;
        const corte = corteTop5(atletas);
        const llamados = [...(soloSugeridos && corte.empateEnCorte ? corte.sugeridos : corte.top)]
            .sort((a, b) => a.dorsal - b.dorsal)
            .map(a => ({ atleta_id: a.atleta_id, dorsal: a.dorsal, nombre: a.nombre }));
        if (!llamados.length) return res.status(400).json({ estado: false, mensaje: 'No hay votos de comparación aún.' });

        const r = await supabaseAdmin.from('eventos').update({
            resultados_en_vivo: { tipo_alerta: 'top5_comparacion', categoria_nombre: cat.data.categorias?.nombre, atletas: llamados, timestamp: Date.now() }
        }).eq('id', cat.data.evento_id);
        if (r.error) throw r.error;
        res.json({ estado: true, mensaje: 'Llamados a escena: ' + llamados.map(a => '#' + a.dorsal).join(', ') });
    } catch (error) {
        console.error('Error llamando Top 5:', error.message);
        res.status(500).json({ estado: false, mensaje: error.message });
    }
};

// El Top 5 solo lo ven estadística y el presidente de mesa.
const soloEstadisticaOPresidente = async (req, res, next) => {
    const user = res.locals.user;
    if (tienePermiso(user?.role, 'computo', 'editar')) return next();
    try {
        const { data, error } = await supabaseAdmin.from('eventos_categorias')
            .select('evento_id').eq('id', req.params.eventoCatId || req.body.eventoCatId).single();
        if (error) throw error;
        const paneles = await panelesDelEvento(data.evento_id);
        if (paneles.some(p => p.jueces.some(j => j.id === user?.id && j.presidente))) return next();
        res.status(403).json({ estado: false, mensaje: 'El Top 5 solo lo ven estadística y el presidente de mesa.' });
    } catch (error) {
        console.error('Error comprobando acceso al Top 5:', error.message);
        res.status(500).json({ estado: false, mensaje: 'No se pudo comprobar el acceso.' });
    }
};

// Con la competencia cerrada la mesa es de solo consulta: ningún voto ni resultado cambia.
const conCompetenciaAbierta = async (req, res, next) => {
    const idEvento = req.body.idEvento || req.body.eventoId;
    try {
        let estado = null;
        if (idEvento) {
            const { data, error } = await supabaseAdmin.from('eventos').select('estado').eq('id', idEvento).maybeSingle();
            if (error) throw error;
            estado = data?.estado;
        } else if (req.body.eventoCatId) {
            const { data, error } = await supabaseAdmin.from('eventos_categorias').select('eventos(estado)').eq('id', req.body.eventoCatId).maybeSingle();
            if (error) throw error;
            estado = data?.eventos?.estado;
        }
        if (COMPETENCIA_CERRADA.includes(estado)) {
            return res.status(409).json({ estado: false, ok: false, mensaje: 'La competencia está cerrada: la mesa es de solo lectura.' });
        }
        next();
    } catch (error) {
        console.error('Error comprobando si la competencia sigue abierta:', error.message);
        res.status(500).json({ estado: false, ok: false, mensaje: 'No se pudo comprobar el estado de la competencia.' });
    }
};

// Resuelve, para una categoría + lista de atletas clasificados, el listado en
// orden de dorsal (llamada a escena) y en orden de posición descendente (para
// anuncio de podio) — prioriza posiciones ya calculadas por el llamador (ej.
// Mesa de Estadísticas, que las computa desde los votos aunque la categoría
// aún no se haya oficializado en competidores.posicion_final).
const _resolverListasClasificados = async (eventoCatId, atletasIdsClasificados, resultados) => {
    const { data: filas } = await supabaseAdmin
        .from('competidores')
        .select('atleta_id, numero_atleta, posicion_final, atletas(nombre)')
        .eq('evento_cat_id', eventoCatId)
        .order('numero_atleta', { ascending: true });

    const elegidos = new Set(atletasIdsClasificados || []);
    const posicionesManual = {};
    (resultados || []).forEach(r => { posicionesManual[r.atleta_id] = r.posicion; });

    const clasificados = unirPorDorsal(filas).filter(g => g.miembros.some(m => elegidos.has(m.atleta_id)));
    const ficha = c => ({ dorsal: c.numero_atleta, nombre: c.atletas?.nombre });

    const enOrdenDorsal = clasificados.map(ficha);
    const enOrdenPosicion = clasificados
        .map(c => ({ ...c, _pos: c.miembros.map(m => posicionesManual[m.atleta_id] ?? m.posicion_final).find(Boolean) }))
        .filter(c => c._pos)
        .sort((a, b) => b._pos - a._pos)
        .map(c => ({ ...ficha(c), posicion: c._pos }));

    return { enOrdenDorsal, enOrdenPosicion };
};

// Resultados calculados en la mesa. Va por el servidor porque el navegador no puede escribir en eventos.
const enviarResultadosMC = async (req, res) => {
    const { idEvento, categoria_nombre, fase_competencia } = req.body;
    const atletas = [].concat(req.body.atletas || []).map(a => ({ dorsal: Number(a.dorsal), nombre: String(a.nombre || ''), lugar: Number(a.lugar) }));
    if (!idEvento || !atletas.length) return res.status(400).json({ estado: false, mensaje: 'No hay resultados que enviar.' });
    try {
        const { eventoCatId, fase } = req.body;
        const bloqueo = eventoCatId && await bloqueoPorDesempate({ fase, eventoCatId, posiciones: new Map(atletas.map(a => [a.dorsal, a.lugar])) });
        if (bloqueo) return res.status(409).json({ estado: false, mensaje: bloqueo });
        const { error } = await supabaseAdmin.from('eventos')
            .update({ resultados_en_vivo: { categoria_nombre, fase_competencia, atletas, timestamp: Date.now() } })
            .eq('id', idEvento);
        if (error) throw error;
        res.json({ estado: true, mensaje: 'Resultados enviados a la pantalla del Maestro de Ceremonias.' });
    } catch (error) {
        console.error('Error enviando resultados al MC:', error.message);
        res.status(500).json({ estado: false, mensaje: 'No se pudieron enviar los resultados.' });
    }
};

// Enviar lista de clasificados/resultados al MC (y a Backstage, salvo en fases finales)
const enviarClasificadosMC = async (req, res) => {
    const { eventoCatId, categoriaNombre, fase, atletasIdsClasificados, resultados } = req.body;
    try {
        const bloqueo = await bloqueoPorDesempate({ fase, eventoCatId });
        if (bloqueo) return res.status(409).json({ ok: false, mensaje: bloqueo });
        const { data: catRel } = await supabaseAdmin
            .from('eventos_categorias')
            .select('evento_id')
            .eq('id', eventoCatId)
            .single();

        const { enOrdenDorsal, enOrdenPosicion } = await _resolverListasClasificados(eventoCatId, atletasIdsClasificados, resultados);

        await supabaseAdmin
            .from('eventos')
            .update({
                resultados_en_vivo: {
                    tipo_alerta: 'clasificados',
                    categoria_nombre: categoriaNombre,
                    fase_competencia: fase,
                    atletas: enOrdenDorsal,
                    atletas_posicion: enOrdenPosicion,
                    timestamp: Date.now()
                }
            })
            .eq('id', catRel.evento_id);

        // Backstage solo necesita saber quién sigue en juego para llamarlo a
        // escena en la SIGUIENTE ronda — en una final ya no hay próxima ronda
        // que anunciar por Backstage, solo el MC anuncia el podio.
        if (!['final_r1', 'final_r2'].includes(fase)) {
            await supabaseAdmin
                .from('eventos')
                .update({ orden_backstage: { fase: (fase || '').toUpperCase(), atletas: enOrdenDorsal } })
                .eq('id', catRel.evento_id);
        }

        res.json({ ok: true });
    } catch (e) {
        res.status(500).json({ ok: false, mensaje: e.message });
    }
};

// Agrega el resultado final de UNA categoría a la cola pendiente del evento
// (eventos.cola_estadisticas_pendiente) — todavía invisible para el MC, solo
// queda "staged" hasta que se presione "Enviar cola de resultados". Reemplaza
// cualquier entrada previa de la misma categoría (idempotente si se agrega 2 veces).
const agregarColaResultados = async (req, res) => {
    const { eventoId, eventoCatId, categoriaNombre, fase, atletasIdsClasificados, resultados } = req.body;
    try {
        const bloqueo = await bloqueoPorDesempate({ fase, eventoCatId });
        if (bloqueo) return res.status(409).json({ ok: false, mensaje: bloqueo });
        const { enOrdenDorsal, enOrdenPosicion } = await _resolverListasClasificados(eventoCatId, atletasIdsClasificados, resultados);

        const { data: eventoRow, error: errEvento } = await supabaseAdmin
            .from('eventos')
            .select('cola_estadisticas_pendiente')
            .eq('id', eventoId)
            .single();
        if (errEvento) throw errEvento;

        const colaActual = (eventoRow.cola_estadisticas_pendiente || []).filter(c => c.evento_cat_id !== eventoCatId);
        colaActual.push({
            evento_cat_id: eventoCatId,
            categoria_nombre: categoriaNombre,
            fase_competencia: fase,
            atletas: enOrdenDorsal,
            atletas_posicion: enOrdenPosicion,
            timestamp: Date.now()
        });

        const { error: errUpdate } = await supabaseAdmin
            .from('eventos')
            .update({ cola_estadisticas_pendiente: colaActual })
            .eq('id', eventoId);
        if (errUpdate) throw errUpdate;

        res.json({ ok: true, pendientes: colaActual.length });
    } catch (e) {
        res.status(500).json({ ok: false, mensaje: e.message });
    }
};

// Vacía la cola pendiente del evento hacia eventos.resultados_en_vivo (el canal
// que Monitor MC sí consume en tiempo real), para que el MC los vaya anunciando
// uno por uno con el botón "Siguiente resultado". No toca Backstage — estos son
// siempre resultados de fase final.
const enviarColaResultados = async (req, res) => {
    const { eventoId } = req.body;
    try {
        const { data: eventoRow, error: errEvento } = await supabaseAdmin
            .from('eventos')
            .select('cola_estadisticas_pendiente')
            .eq('id', eventoId)
            .single();
        if (errEvento) throw errEvento;

        const cola = eventoRow.cola_estadisticas_pendiente || [];
        if (!cola.length) return res.status(400).json({ ok: false, mensaje: 'No hay resultados pendientes en la cola.' });

        const { error: errUpdate } = await supabaseAdmin
            .from('eventos')
            .update({
                resultados_en_vivo: { tipo_alerta: 'cola_resultados', cola, indice: 0, timestamp: Date.now() },
                cola_estadisticas_pendiente: []
            })
            .eq('id', eventoId);
        if (errUpdate) throw errUpdate;

        res.json({ ok: true, enviados: cola.length });
    } catch (e) {
        res.status(500).json({ ok: false, mensaje: e.message });
    }
};

const imprimirCertificadosMasivos = async (req, res) => {
    const { eventoId } = req.params;
    // Con ?categoria=<eventos_categorias.id> se imprimen solo los de esa categoría (premiación en vivo).
    const eventoCatId = req.query.categoria || null;
    try {
        let consulta = supabaseAdmin
            .from('competidores')
            .select(`
                id, numero_atleta, posicion_final,
                atletas(nombre),
                eventos_categorias(orden_secuencia_categoria, categorias(nombre)),
                eventos(nombre)
            `)
            .eq('id_evento', eventoId)
            .eq('estatus_pesaje', 'aprobado');
        if (eventoCatId) consulta = consulta.eq('evento_cat_id', eventoCatId);

        const { data: resultados, error } = await consulta;
        if (error) throw error;

        // Sin ningún lugar guardado todos saldrían como «Participante»: la categoría aún no se oficializa.
        if (eventoCatId && !resultados.some(r => r.posicion_final != null)) {
            return res.status(409).send('Esta categoría todavía no tiene resultados oficializados. Oficialícelos en la Mesa de Cómputo y vuelva a imprimir los certificados.');
        }

        const ordenCategoria = (r) => r.eventos_categorias?.orden_secuencia_categoria ?? Infinity;
        const lugar = (r) => r.posicion_final ?? Infinity;
        resultados.sort((a, b) =>
            ordenCategoria(a) - ordenCategoria(b) || lugar(a) - lugar(b) || (a.numero_atleta ?? 0) - (b.numero_atleta ?? 0));

        // Generamos los QR para cada certificado individualmente en el servidor
        const resultadosConQR = await Promise.all(resultados.map(async (r) => {
            const validUrl = `${req.protocol}://${req.get('host')}/eventos/validar-logro/${r.id}`;
            const qrCode = await QRCode.toDataURL(validUrl, { margin: 1, color: { dark: '#002d72' } });
            return { ...r, atletas: { ...r.atletas, nombre: normalizarNombre(r.atletas?.nombre) }, qrCode };
        }));

        // Al imprimir todo el evento, los certificados de campeón absoluto van al final.
        const absolutos = eventoCatId ? [] : await certificadosAbsolutos(req, eventoId);

        res.render('reportes/impresion_masiva', { resultados: [...resultadosConQR, ...absolutos] });
    } catch (error) {
        console.error("Error en impresión masiva:", error.message);
        res.status(500).send('No se pudieron generar los certificados.');
    }
};

const verCertificadoPreview = async (req, res) => {
    const { idCompetidor } = req.params;
    try {
        const { data: comp, error } = await supabaseAdmin
            .from('competidores')
            .select(`
                id,
                posicion_final,
                eventos ( id, nombre, lugar, fecha_inicio, estado ),
                eventos_categorias ( categorias ( nombre ) ),
                atletas ( id, nombre, cedula )
            `)
            .eq('id', idCompetidor)
            .single();

        if (error || !comp) return res.status(404).send('Registro no encontrado.');

        // Disponible desde que el evento está en curso (para entrega en tarima) o finalizado
        const estadosPermitidos = ['en_progreso', 'finalizado'];
        if (!estadosPermitidos.includes(comp.eventos?.estado)) {
            return res.send("El certificado estará disponible una vez el evento haya iniciado.");
        }

        // Generar QR de validación dinámico
        const validUrl = `${req.protocol}://${req.get('host')}/eventos/validar-logro/${comp.id}`;
        const qrValidacion = await QRCode.toDataURL(validUrl, { margin: 1, color: { dark: '#002d72' } });

        res.render('reportes/certificado', {
            atleta: { ...comp.atletas, nombre: normalizarNombre(comp.atletas?.nombre) },
            evento: comp.eventos,
            posicion: comp.posicion_final ? `${comp.posicion_final}° Lugar` : null,
            categoria: comp.eventos_categorias?.categorias?.nombre || 'N/A',
            qrValidacion
        });
    } catch (error) {
        console.error('🔥 Error al previsualizar certificado:', error.message);
        res.status(500).send(error.message);
    }
};

/**
 * Busca la categoría actualmente activa en el evento y redirige a la mesa de cómputo.
 * Esto permite al estadístico tener una "pantalla única" desde el Centro de Mando.
 */
// Entrada única a la mesa: la categoría en tarima y, si no hay ninguna, la primera con algo que ver.
const verMesaComputoActual = async (req, res) => {
    const { id: eventoId } = req.params;
    try {
        let catId = await categoriaActualDelEvento(eventoId);
        if (!catId) {
            const { evento, categorias, competidores, votos } = await datosDeMesa(eventoId);
            catId = categoriasDeMesa({ categorias, competidores, votos, cronograma: evento.cronograma_mc })[0]?.id;
        }
        if (!catId) return res.status(404).send('Este evento todavía no tiene categorías con atletas pesados.');
        res.redirect(`/eventos/${eventoId}/computo/${catId}`);
    } catch (error) {
        console.error("Error al localizar mesa actual:", error.message);
        res.redirect(`/eventos/${eventoId}/centro-mando`);
    }
};

const verPresidenteMesaActual = async (req, res) => {
    const { id: eventoId } = req.params;
    try {
        const catId = await categoriaActualDelEvento(eventoId);
        if (!catId) {
            return res.status(404).send("No hay ninguna categoría activa en tarima actualmente. Por favor, abra una categoría en el panel de Preparación.");
        }

        res.redirect(`/estadisticas/presidente-mesa/${catId}`);
    } catch (error) {
        console.error("Error al localizar presidente de mesa:", error.message);
        res.redirect(`/eventos/${eventoId}/centro-mando`);
    }
};

module.exports = {
    listarEstadisticas,
    verCalculosEvento,
    calcularPosiciones,
    verMesaComputo,
    guardarVoto,
    oficializarCategoria,
    prepararPremiacion,
    imprimirBoletas,
    verPresidenteMesa,
    verComparacionJuez,
    guardarTop5,
    marcarFinalistas,
    llamarTop5,
    soloEstadisticaOPresidente,
    conCompetenciaAbierta,
    obtenerTop5,
    enviarResultadosMC,
    enviarClasificadosMC,
    agregarColaResultados,
    enviarColaResultados,
    imprimirCertificadosMasivos,
    verCertificadoPreview,
    verMesaComputoActual,
    verPresidenteMesaActual
};