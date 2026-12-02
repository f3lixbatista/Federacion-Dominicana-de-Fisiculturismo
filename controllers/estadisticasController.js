const { supabase, supabaseAdmin } = require('../config/supabase');
const QRCode = require('qrcode');
const votingService = require('../services/votingService');
const { tienePermiso } = require('../services/permisosService');
const { panelesDelEvento, elegirPanel, votosFueraDelPanel } = require('../services/panelesService');
const { unirPorDorsal } = require('../services/dorsalService');
const { normalizarNombre } = require('../services/textoService');
const { certificadosAbsolutos } = require('./absolutosController');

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

const verMesaComputo = async (req, res) => {
    const { eventoCatId } = req.params;
    const { fase = 'auto' } = req.query; // eliminatoria, semifinal, final_r1, final_r2
    try {
        const { data: categoriaRel, error: errCat } = await supabaseAdmin
            .from('eventos_categorias')
            .select('*, categorias(nombre)')
            .eq('id', eventoCatId)
            .single();

        if (errCat) throw errCat;

        const { data: filas } = await supabaseAdmin
            .from('competidores')
            .select('atleta_id, numero_atleta, puntos_totales, clasificado_fase, atletas(nombre)')
            .eq('evento_cat_id', eventoCatId)
            .eq('estatus_pesaje', 'aprobado')
            .order('numero_atleta', { ascending: true });
        const todos = unirPorDorsal(filas);
        // Hay finalistas marcados cuando alguien de la categoría quedó fuera.
        const finalistas = todos.some(a => a.clasificado_fase === false) ? todos.filter(a => a.clasificado_fase !== false) : [];

        const { data: categorias, error: errCats } = await supabaseAdmin
            .from('eventos_categorias')
            .select('id, categorias(nombre), competidores(estatus_pesaje)')
            .eq('evento_id', categoriaRel.evento_id)
            .neq('estatus_logistica', 'cerrada')
            .order('orden_secuencia_categoria', { ascending: true });
        if (errCats) throw errCats;

        // Lógica Automática de Fase (Si no se fuerza por URL)
        let faseTrabajo = fase;
        if (fase === 'auto') {
            faseTrabajo = finalistas.length ? 'final_r1' : votingService.resolverFaseAutomatica(todos.length);
        }
        const atletas = faseTrabajo.startsWith('final') && finalistas.length ? finalistas : todos;

        const { data: votosEmitidos } = await supabaseAdmin
            .from('votaciones_jueces')
            .select('atleta_id, juez_id, posicion_asignada, panel_id')
            .eq('evento_cat_id', eventoCatId)
            .eq('fase_competencia', faseTrabajo);

        const paneles = await panelesDelEvento(categoriaRel.evento_id);
        const panel = elegirPanel(paneles, { pedido: req.query.panel, preferido: req.query.prefer, votos: votosEmitidos || [] });

        // Preparar mapa de votos para la vista unificada
        const mapaVotos = {};
        const porIntegrante = {};
        atletas.forEach(a => {
            mapaVotos[a.atleta_id] = {};
            a.miembros.forEach(m => { porIntegrante[m.atleta_id] = mapaVotos[a.atleta_id]; });
        });
        (votosEmitidos || []).forEach(v => { if (porIntegrante[v.atleta_id]) porIntegrante[v.atleta_id][v.juez_id] = v.posicion_asignada; });

        res.render('estadisticas/computo', {
            eventoId: categoriaRel.evento_id,
            catRelId: eventoCatId,
            categoriaNombre: categoriaRel?.categorias?.nombre,
            jueces: panel?.jueces || [],
            paneles,
            panelActivo: panel,
            votosFuera: votosFueraDelPanel(panel, votosEmitidos || []),
            finalistas: finalistas.map(a => a.numero_atleta),
            atletas: (atletas || []).map(a => ({ id: a.atleta_id, dorsal: a.numero_atleta, nombre: a.atletas?.nombre || '—', puntos_r1: a.puntos_totales || 0 })),
            mapaVotos,
            faseTrabajo,
            categorias: categorias
                .filter(c => c.competidores.some(x => x.estatus_pesaje === 'aprobado'))
                .map(c => ({ id: c.id, nombre: c.categorias?.nombre }))
        });
    } catch (error) {
        res.status(500).send('Error: ' + error.message);
    }
};

// El voto digitado pasa por el servidor: RLS rechaza la escritura directa del estadístico.
const guardarVoto = async (req, res) => {
    const { eventoCatId, juezId, atletaId, posicion, fase, panelId } = req.body;
    const lugar = Number(posicion);
    if (!eventoCatId || !juezId || !atletaId || !Number.isInteger(lugar) || lugar < 1
        || ![...FASES_ORDEN, 'absoluto'].includes(fase)) {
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

        res.json({ estado: true });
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

        res.json({ estado: true, mensaje: "Categoría oficializada. Resultados publicados." });
    } catch (error) {
        res.status(500).json({ estado: false, mensaje: error.message });
    }
};

const FASES_ORDEN = ['eliminatoria', 'semifinal', 'final_r1', 'final_r2'];
const FASES_LABEL = {
    eliminatoria: 'Eliminatoria',
    semifinal: 'Semifinal',
    final_r1: 'Final — Ronda 1',
    final_r2: 'Final — Ronda 2'
};

/**
 * Vista de solo lectura (auditoría/protestas/calidad de jueces): todas las
 * categorías del evento como pestañas, y dentro de cada una un bloque de
 * tabla por cada etapa que realmente tenga votos registrados. Reusa
 * votingService.calcularPosicionesFinales — el mismo cálculo real que usa
 * la Mesa de Cómputo operativa — para no reimplementar el algoritmo IFBB
 * por tercera vez.
 */
const verMesaEstadisticas = async (req, res) => {
    const { idEvento } = req.params;
    try {
        const { data: evento, error: errEvento } = await supabaseAdmin
            .from('eventos')
            .select('id, nombre, cola_estadisticas_pendiente')
            .eq('id', idEvento)
            .single();
        if (errEvento) throw errEvento;

        const colaPendiente = evento.cola_estadisticas_pendiente || [];
        const evCatIdsEnCola = new Set(colaPendiente.map(c => c.evento_cat_id));
        const puedeGestionarCola = tienePermiso(res.locals.user?.role, 'computo', 'editar');

        const { data: eventosCategorias, error: errCats } = await supabaseAdmin
            .from('eventos_categorias')
            .select('id, orden_secuencia_categoria, categorias(nombre)')
            .eq('evento_id', idEvento)
            .order('orden_secuencia_categoria', { ascending: true });
        if (errCats) throw errCats;

        const { data: sillasJueces } = await supabaseAdmin
            .from('panel_sillas_jueces')
            .select('numero_silla, profiles(id, nombre), paneles_jueces!inner(id_evento)')
            .eq('paneles_jueces.id_evento', idEvento)
            .order('numero_silla', { ascending: true });
        // Una columna por juez aunque esté en varios paneles: repetirlo sumaría su voto dos veces.
        const jueces = [...new Map((sillasJueces || []).map(s => [s.profiles?.id, { id: s.profiles?.id, nombre: s.profiles?.nombre || '—' }])).values()];

        const evCatIds = (eventosCategorias || []).map(c => c.id);

        const { data: todosCompetidores } = evCatIds.length
            ? await supabaseAdmin
                .from('competidores')
                .select('evento_cat_id, atleta_id, numero_atleta, posicion_final, atletas(nombre)')
                .in('evento_cat_id', evCatIds)
            : { data: [] };

        const { data: todosVotos } = evCatIds.length
            ? await supabaseAdmin
                .from('votaciones_jueces')
                .select('evento_cat_id, juez_id, atleta_id, posicion_asignada, fase_competencia')
                .in('evento_cat_id', evCatIds)
            : { data: [] };

        const competidoresPorCat = {};
        (todosCompetidores || []).forEach(c => {
            (competidoresPorCat[c.evento_cat_id] = competidoresPorCat[c.evento_cat_id] || []).push(c);
        });
        const votosPorCat = {};
        (todosVotos || []).forEach(v => {
            (votosPorCat[v.evento_cat_id] = votosPorCat[v.evento_cat_id] || []).push(v);
        });

        const categorias = (eventosCategorias || []).map(ec => {
            const competidores = unirPorDorsal((competidoresPorCat[ec.id] || [])
                .sort((a, b) => (a.numero_atleta || 0) - (b.numero_atleta || 0)));
            const votos = votosPorCat[ec.id] || [];
            const fasesPresentes = FASES_ORDEN.filter(f => votos.some(v => v.fase_competencia === f));

            let fases;
            if (fasesPresentes.length === 0 && competidores.length > 0) {
                // Aún no se ha votado nada en esta categoría — igual se muestra la
                // tabla de la fase que le corresponde (misma auto-detección que el
                // resto del sistema) con los atletas ya inscritos; lo único que
                // falta son los votos/total/lugar, que quedan en blanco.
                const faseEsperada = votingService.resolverFaseAutomatica(competidores.length);
                fases = [{
                    fase: faseEsperada,
                    faseLabel: FASES_LABEL[faseEsperada] || faseEsperada,
                    conVotos: false,
                    filas: competidores.map(c => ({
                        atleta_id: c.atleta_id,
                        atleta: c.atletas?.nombre || '—',
                        dorsal: c.numero_atleta,
                        votosJuez: jueces.map(() => ({ valor: undefined, descartado: false })),
                        total: null,
                        lugarSugerido: null,
                        empateDetectado: false
                    }))
                }];
            } else {
                // El recorte de extremos y el desempate ya NO se calculan aquí —
                // el estadístico los controla a mano en el cliente (botón de
                // recorte manual + panel de desempate separado, ver mesa_estadisticas.ejs).
                // El servidor solo entrega los votos crudos, alineados con `jueces`.
                fases = fasesPresentes.map(fase => {
                    const votosFase = votos.filter(v => v.fase_competencia === fase);

                    const votosPorAtletaJuez = {};
                    votosFase.forEach(v => {
                        (votosPorAtletaJuez[v.atleta_id] = votosPorAtletaJuez[v.atleta_id] || {})[v.juez_id] = v.posicion_asignada;
                    });

                    const filas = competidores
                        .filter(c => votosPorAtletaJuez[c.atleta_id])
                        .map(c => ({
                            atleta_id: c.atleta_id,
                            atleta: c.atletas?.nombre || '—',
                            dorsal: c.numero_atleta,
                            votos: jueces.map(j => {
                                const val = votosPorAtletaJuez[c.atleta_id]?.[j.id];
                                return (val === undefined) ? null : val;
                            })
                        }));

                    return { fase, faseLabel: FASES_LABEL[fase] || fase, conVotos: true, filas };
                });
            }

            return {
                id: ec.id,
                nombre: ec.categorias?.nombre || 'Sin nombre',
                fases,
                tieneAtletas: competidores.length > 0,
                enCola: evCatIdsEnCola.has(ec.id)
            };
        });

        res.render('estadisticas/mesa_estadisticas', {
            evento, categorias, jueces,
            puedeGestionarCola,
            colaPendienteCount: colaPendiente.length
        });
    } catch (error) {
        res.status(500).send('Error cargando Mesa de Estadísticas: ' + error.message);
    }
};

// Lógica para determinar el orden de premiación (Inversa para MC)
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
            .select('id, categorias(nombre, modalidad), competidores(numero_atleta, atletas(nombre))')
            .eq('evento_id', idEvento)
            .eq('competidores.estatus_pesaje', 'aprobado')
            .neq('estatus_logistica', 'cerrada')
            .order('orden_secuencia_categoria', { ascending: true });

        if (error) throw error;
        const { data: evento, error: errEv } = await supabaseAdmin
            .from('eventos').select('nombre').eq('id', idEvento).single();
        if (errEv) throw errEv;
        res.render('estadisticas/print_boletas', { categorias: categorias.map(c => ({ ...c, competidores: unirPorDorsal(c.competidores) })).filter(c => c.competidores.length > 1), evento });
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

        const { data: competidores } = await supabaseAdmin
            .from('competidores')
            .select('atleta_id, numero_atleta, foto_atletica_url, atletas(nombre, provincia)')
            .eq('evento_cat_id', eventoCatId)
            .order('numero_atleta', { ascending: true });

        const total = (competidores || []).length;
        const faseActual = faseParam || votingService.resolverFaseAutomatica(total);
        const requiereTop5 = total > 7;
        const limiteClasificacion = faseActual === 'eliminatoria' ? 15 : 6;

        const { data: preSeleccion } = await supabaseAdmin
            .from('pre_seleccion_top5')
            .select('atleta_id, juez_id, profiles(nombre)')
            .eq('evento_cat_id', eventoCatId);

        // Conteo de votos por atleta
        const consenso = {};
        (preSeleccion || []).forEach(v => {
            if (!consenso[v.atleta_id]) consenso[v.atleta_id] = { count: 0, jueces: [] };
            consenso[v.atleta_id].count++;
            consenso[v.atleta_id].jueces.push(v.profiles?.nombre || 'Juez');
        });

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
            competidores: (competidores || []).map(c => ({
                atleta_id: c.atleta_id,
                dorsal: c.numero_atleta,
                nombre: c.atletas?.nombre,
                provincia: c.atletas?.provincia,
                foto_url: c.foto_atletica_url
            })),
            faseActual,
            requiereTop5,
            limiteClasificacion,
            totalJueces: jueces.length,
            jueces,
            consenso
        });
    } catch (error) {
        console.error("Error en panel presidente mesa:", error.message);
        res.redirect('/eventos/competencias');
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
        const pasan = filas.filter(f => dorsales.includes(f.numero_atleta)).map(f => f.id);
        const fuera = filas.filter(f => !dorsales.includes(f.numero_atleta)).map(f => f.id);
        for (const [ids, valor] of [[pasan, true], [fuera, false]]) {
            if (!ids.length) continue;
            const r = await supabaseAdmin.from('competidores').update({ clasificado_fase: valor }).in('id', ids);
            if (r.error) throw r.error;
        }
        res.json({ estado: true, mensaje: 'Finalistas marcados: ' + dorsales.sort((a, b) => a - b).join(', ') });
    } catch (error) {
        console.error('Error marcando finalistas:', error.message);
        res.status(500).json({ estado: false, mensaje: error.message });
    }
};

// Llama a tarima a los elegidos en el Top 5 (el navegador no tiene permiso para escribir en eventos).
const llamarTop5 = async (req, res) => {
    const { eventoCatId } = req.body;
    try {
        const [cat, votos, filas] = await Promise.all([
            supabaseAdmin.from('eventos_categorias').select('evento_id, categorias(nombre)').eq('id', eventoCatId).single(),
            supabaseAdmin.from('pre_seleccion_top5').select('atleta_id').eq('evento_cat_id', eventoCatId),
            supabaseAdmin.from('competidores').select('atleta_id, numero_atleta, atletas(nombre)').eq('evento_cat_id', eventoCatId)
        ]);
        const error = cat.error || votos.error || filas.error;
        if (error) throw error;
        const conteo = {};
        votos.data.forEach(v => { conteo[v.atleta_id] = (conteo[v.atleta_id] || 0) + 1; });
        const top5 = filas.data
            .filter(f => conteo[f.atleta_id])
            .sort((a, b) => conteo[b.atleta_id] - conteo[a.atleta_id] || a.numero_atleta - b.numero_atleta)
            .slice(0, 5)
            .sort((a, b) => a.numero_atleta - b.numero_atleta)
            .map(f => ({ atleta_id: f.atleta_id, dorsal: f.numero_atleta, nombre: f.atletas?.nombre, votos: conteo[f.atleta_id] }));
        if (!top5.length) return res.status(400).json({ estado: false, mensaje: 'No hay votos de comparación aún.' });

        const r = await supabaseAdmin.from('eventos').update({
            resultados_en_vivo: { tipo_alerta: 'top5_comparacion', categoria_nombre: cat.data.categorias?.nombre, atletas: top5, timestamp: Date.now() }
        }).eq('id', cat.data.evento_id);
        if (r.error) throw r.error;
        res.json({ estado: true, mensaje: 'Top 5 llamado a tarima: ' + top5.map(a => '#' + a.dorsal).join(', ') });
    } catch (error) {
        console.error('Error llamando Top 5:', error.message);
        res.status(500).json({ estado: false, mensaje: error.message });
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

// Enviar lista de clasificados/resultados al MC (y a Backstage, salvo en fases finales)
const enviarClasificadosMC = async (req, res) => {
    const { eventoCatId, categoriaNombre, fase, atletasIdsClasificados, resultados } = req.body;
    try {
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
const verMesaComputoActual = async (req, res) => {
    const { id: eventoId } = req.params;
    try {
        const { data: catActiva, error } = await supabaseAdmin
            .from('eventos_categorias')
            .select('id')
            .eq('evento_id', eventoId)
            .in('estatus_logistica', ['abierta activa', 'abierta exhibicion', 'exhibicion'])
            .order('orden_secuencia_categoria', { ascending: true })
            .limit(1)
            .single();

        if (error || !catActiva) {
            return res.status(404).send("No hay ninguna categoría activa en tarima actualmente. Por favor, abra una categoría en el panel de Preparación.");
        }

        res.redirect(`/eventos/${eventoId}/computo/${catActiva.id}`);
    } catch (error) {
        console.error("Error al localizar mesa actual:", error.message);
        res.redirect(`/eventos/${eventoId}/centro-mando`);
    }
};

const verPresidenteMesaActual = async (req, res) => {
    const { id: eventoId } = req.params;
    try {
        const { data: catActiva, error } = await supabaseAdmin
            .from('eventos_categorias')
            .select('id')
            .eq('evento_id', eventoId)
            .in('estatus_logistica', ['abierta activa', 'abierta exhibicion', 'exhibicion'])
            .order('orden_secuencia_categoria', { ascending: true })
            .limit(1)
            .single();

        if (error || !catActiva) {
            return res.status(404).send("No hay ninguna categoría activa en tarima actualmente. Por favor, abra una categoría en el panel de Preparación.");
        }

        res.redirect(`/estadisticas/presidente-mesa/${catActiva.id}`);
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
    verMesaEstadisticas,
    guardarVoto,
    oficializarCategoria,
    prepararPremiacion,
    imprimirBoletas,
    verPresidenteMesa,
    verComparacionJuez,
    guardarTop5,
    marcarFinalistas,
    llamarTop5,
    enviarClasificadosMC,
    agregarColaResultados,
    enviarColaResultados,
    imprimirCertificadosMasivos,
    verCertificadoPreview,
    verMesaComputoActual,
    verPresidenteMesaActual
};