// Boleta digital híbrida: el juez firma la de papel (la oficial) y la transcribe aquí.
// La RLS de votaciones_jueces exige MFA y no hay pantalla para activarlo; por decisión del administrador
// el voto entra por el servidor sin MFA. Por eso aquí se valida todo: silla, atletas, puestos y un solo envío.
const { supabaseAdmin } = require('../config/supabase');
const { panelesDelEvento, elegirPanel } = require('../services/panelesService');
const { programaInicial } = require('./programaController');
const { agruparAbsolutos, claveGrupo } = require('./absolutosController');
const { resolverFaseAutomatica, calcularPosicionesFinales } = require('../services/votingService');

const EN_TARIMA = ['abierta activa', 'abierta exhibicion', 'exhibicion'];
const NIVEL = { eliminatoria: 0, semifinal: 1, final: 2 };
const ETIQUETA = { eliminatoria: 'Eliminatoria', semifinal: 'Semifinal', final_r1: 'Final', final_r2: 'Final · Round 2' };

const porDorsal = (filas) => {
    const grupos = new Map();
    filas.forEach(c => {
        const g = grupos.get(c.numero_atleta) || { dorsal: c.numero_atleta, nombres: [], miembros: [] };
        g.nombres.push(c.atletas?.nombre || 'Atleta');
        g.miembros.push({ atletaId: c.atleta_id, eventoCatId: c.evento_cat_id });
        grupos.set(c.numero_atleta, g);
    });
    return [...grupos.values()].sort((a, b) => a.dorsal - b.dorsal);
};

// Las boletas salen en el orden del programa del evento (con sus fases y rounds).
function armarBoletas(eventosCategorias, competidores, cronograma) {
    const filas = {};
    competidores.filter(c => c.numero_atleta).forEach(c => (filas[c.evento_cat_id] ||= []).push(c));

    const categorias = eventosCategorias
        .filter(ec => EN_TARIMA.includes(ec.estatus_logistica) && filas[ec.id])
        .map(ec => ({ id: ec.id, nombre: ec.categorias?.nombre || 'Categoría', competidores: porDorsal(filas[ec.id]).length }));
    const porId = new Map(categorias.map(c => [c.id, c]));
    // Con un solo competidor no se vota.
    const sinBoleta = new Set(categorias.filter(c => c.competidores < 2).map(c => c.id));

    const bloques = [...programaInicial(categorias, cronograma), ...programaInicial(categorias, [])];
    const boletas = new Map();
    bloques.filter(b => b.evento_cat_id && porId.has(b.evento_cat_id) && !sinBoleta.has(b.evento_cat_id) && b.fase).forEach(b => {
        const cat = porId.get(b.evento_cat_id);
        const fase = b.fase === 'final' ? (Number(b.round) === 2 ? 'final_r2' : 'final_r1') : b.fase;
        const id = `${cat.id}:${fase}`;
        if (boletas.has(id)) return;
        const auto = resolverFaseAutomatica(cat.competidores);
        const inicial = auto === 'final_r1' ? 'final' : auto;
        const avanza = NIVEL[b.fase] > NIVEL[inicial];
        // Finalistas marcados en el cómputo: la final lleva solo a ellos.
        const marcados = avanza && b.fase === 'final' && filas[cat.id].some(c => c.clasificado_fase === false);
        const atletas = porDorsal(marcados ? filas[cat.id].filter(c => c.clasificado_fase !== false) : filas[cat.id]);
        boletas.set(id, {
            id, fase, titulo: cat.nombre, etiqueta: ETIQUETA[fase], atletas,
            puestos: avanza && !marcados ? Math.min(atletas.length, b.fase === 'semifinal' ? 15 : 6) : atletas.length,
            pendiente: avanza && !marcados,
            deFinalistas: marcados
        });
    });

    const absolutos = agruparAbsolutos(eventosCategorias, competidores).filter(g => g.disputable).map(g => {
        const atletas = porDorsal(g.campeones);
        return { id: `abs:${g.clave}`, fase: 'absoluto', titulo: `${g.disciplina} (${g.modalidad})`, etiqueta: 'Absoluto', atletas, puestos: atletas.length };
    });

    return [...boletas.values(), ...absolutos];
}

const votosDe = (boleta, votos) => {
    const cats = new Set(boleta.atletas.flatMap(a => a.miembros.map(m => m.eventoCatId)));
    return votos.filter(v => v.fase_competencia === boleta.fase && cats.has(v.evento_cat_id));
};

// Devuelve las filas a insertar o lanza el motivo por el que la boleta no es válida.
function filasDeVoto(boleta, posiciones) {
    const marcados = boleta.atletas
        .map(a => ({ a, lugar: Number(posiciones?.[a.dorsal]) }))
        .filter(x => posiciones?.[x.a.dorsal] !== undefined && posiciones[x.a.dorsal] !== '');
    const lugares = marcados.map(x => x.lugar).sort((x, y) => x - y);
    if (marcados.length !== boleta.puestos || lugares.some((l, i) => l !== i + 1)) {
        throw new Error(`Debes asignar los puestos del 1 al ${boleta.puestos}, sin repetir ni saltar.`);
    }
    return marcados.flatMap(({ a, lugar }) => a.miembros.map(m => ({
        evento_cat_id: m.eventoCatId, atleta_id: m.atletaId, posicion_asignada: lugar, fase_competencia: boleta.fase
    })));
}

async function _boletasDelEvento(idEvento) {
    const [evento, cats, comps] = await Promise.all([
        supabaseAdmin.from('eventos').select('id, nombre, estado, cronograma_mc').eq('id', idEvento).single(),
        supabaseAdmin.from('eventos_categorias')
            .select('id, orden_secuencia_categoria, estatus_logistica, categorias(nombre, disciplina, modalidad, division)')
            .eq('evento_id', idEvento)
            .order('orden_secuencia_categoria', { ascending: true }),
        supabaseAdmin.from('competidores')
            .select('id, evento_cat_id, atleta_id, numero_atleta, posicion_final, es_ganador_absoluto, clasificado_fase, atletas(nombre)')
            .eq('id_evento', idEvento)
            .eq('estatus_pesaje', 'aprobado')
    ]);
    const error = evento.error || cats.error || comps.error;
    if (error) throw error;
    return { evento: evento.data, boletas: armarBoletas(cats.data, comps.data, evento.data.cronograma_mc || []) };
}

async function _datos(idEvento, juezId) {
    const [base, votos, paneles] = await Promise.all([
        _boletasDelEvento(idEvento),
        supabaseAdmin.from('votaciones_jueces')
            .select('evento_cat_id, atleta_id, posicion_asignada, fase_competencia')
            .eq('id_evento', idEvento)
            .eq('juez_id', juezId),
        panelesDelEvento(idEvento)
    ]);
    if (votos.error) throw votos.error;

    const sillas = paneles.flatMap(p => p.jueces.filter(j => j.id === juezId).map(j => ({ panelId: p.id, panel: p.numero, silla: j.silla })));
    return { ...base, sillas, votos: votos.data };
}

// Quiénes pasarían según los votos ya digitados de la fase anterior; es solo una sugerencia para marcar.
function clasificadosSugeridos(boleta, votos) {
    const categoria = boleta.id.split(':')[0];
    const anterior = boleta.fase === 'semifinal' ? 'eliminatoria' : 'semifinal';
    const porDorsalVotos = {};
    boleta.atletas.forEach(a => {
        // En parejas los dos tienen los mismos votos: se toma uno para no contarlos doble.
        const suyos = votos.filter(v => v.evento_cat_id === categoria && v.fase_competencia === anterior && v.atleta_id === a.miembros[0].atletaId);
        if (suyos.length) porDorsalVotos[a.dorsal] = suyos.map(v => v.posicion_asignada);
    });
    return calcularPosicionesFinales(porDorsalVotos).slice(0, boleta.puestos).map(r => Number(r.atleta_id));
}

// Boletas de papel pequeñas para cortar, en el orden de las categorías. Las fases que dependen de una
// anterior no salen en la tanda: se imprimen aparte cuando se sabe quiénes pasaron.
const verBoletasPapel = async (req, res) => {
    try {
        const { idEvento } = req.params;
        const copias = Math.min(Math.max(parseInt(req.query.copias, 10) || 5, 1), 11);
        const { evento, boletas } = await _boletasDelEvento(idEvento);
        const numeradas = boletas.map((b, i) => ({ ...b, numero: i + 1 }));

        const { data: votos, error } = await supabaseAdmin.from('votaciones_jueces')
            .select('evento_cat_id, atleta_id, posicion_asignada, fase_competencia')
            .eq('id_evento', idEvento)
            .in('fase_competencia', ['eliminatoria', 'semifinal']);
        if (error) throw error;
        const pendientes = numeradas.filter(b => b.pendiente).map(b => ({ ...b, sugeridos: clasificadosSugeridos(b, votos) }));

        let lista = numeradas.filter(b => !b.pendiente && !b.deFinalistas);
        const listas = numeradas.filter(b => b.deFinalistas);
        let final = null;
        const pedida = numeradas.find(b => (b.pendiente || b.deFinalistas) && b.id === req.query.final);
        if (pedida) {
            const elegidos = new Set([].concat(req.query.d || []).map(Number));
            const atletas = pedida.atletas.filter(a => elegidos.has(a.dorsal));
            if (atletas.length) {
                final = { ...pedida, atletas, puestos: atletas.length };
                lista = [final];
            }
        }
        res.render('estadisticas/boletas_cortar', { evento, lista, pendientes, listas, final, copias });
    } catch (error) {
        console.error('Error armando boletas para cortar:', error.message);
        res.status(500).send('No se pudieron generar las boletas.');
    }
};

// El absoluto usa las mismas boletas para cortar; sin disciplina salen todos los que ya se pueden disputar.
const verBoletaAbsoluto = async (req, res) => {
    try {
        const { idEvento } = req.params;
        const { disciplina, modalidad, panel } = req.query;
        const [{ evento, boletas }, paneles] = await Promise.all([_boletasDelEvento(idEvento), panelesDelEvento(idEvento)]);
        const pedido = disciplina ? `abs:${claveGrupo(disciplina, modalidad)}` : null;
        const lista = boletas.map((b, i) => ({ ...b, numero: i + 1 }))
            .filter(b => b.fase === 'absoluto' && (!pedido || b.id === pedido));
        if (!lista.length) return res.status(404).send('Este absoluto todavía no tiene 2 ganadores oficializados.');
        const sillas = elegirPanel(paneles, { pedido: panel })?.jueces.length || 7;
        const copias = Math.min(Math.max(parseInt(req.query.copias, 10) || sillas, 1), 11);
        res.render('estadisticas/boletas_cortar', { evento, lista, pendientes: [], listas: [], final: null, copias });
    } catch (error) {
        console.error('Error armando boletas de absoluto:', error.message);
        res.status(500).send('No se pudieron generar las boletas.');
    }
};

const verBoleta = async (req, res) => {
    try {
        const { evento, sillas, votos, boletas } = await _datos(req.params.id, res.locals.user.id);
        const lista = boletas.filter(b => !b.pendiente).map(b => ({ ...b, enviada: votosDe(b, votos).length > 0 }));
        // Sigue la última enviada: un juez relevado no se queda atascado en las que juzgó otro.
        const ultima = lista.reduce((u, b, i) => (b.enviada ? i : u), -1);
        const actual = lista.find(b => b.id === req.query.b)
            || lista.slice(ultima + 1).find(b => !b.enviada) || lista.find(b => !b.enviada) || lista[0] || null;
        const misVotos = {};
        if (actual) votosDe(actual, votos).forEach(v => { misVotos[v.atleta_id] = v.posicion_asignada; });

        res.render('eventos/boleta', { evento, sillas, boletas: lista, actual, misVotos });
    } catch (error) {
        console.error('Error abriendo boleta digital:', error.message);
        res.status(500).send('No se pudo abrir la boleta. Recarga la página.');
    }
};

const enviarBoleta = async (req, res) => {
    const juezId = res.locals.user.id;
    const rechazar = (codigo, mensaje) => res.status(codigo).json({ estado: false, mensaje });
    try {
        const { evento, sillas, votos, boletas } = await _datos(req.params.id, juezId);
        if (evento.estado !== 'en_progreso') return rechazar(403, 'La competencia no está en curso.');
        if (!sillas.length) return rechazar(403, 'No tienes silla en ningún panel de este evento.');
        const boleta = boletas.find(b => b.id === req.body.boleta && !b.pendiente);
        if (!boleta) return rechazar(400, 'Esa boleta no existe.');
        const yaEnviada = 'Ya hay votos tuyos en esta boleta. Para corregir, avisa al estadístico.';
        if (votosDe(boleta, votos).length) return rechazar(409, yaEnviada);

        let filas;
        try {
            filas = filasDeVoto(boleta, req.body.posiciones);
        } catch (error) {
            return rechazar(400, error.message);
        }
        const panelId = sillas.length === 1 ? sillas[0].panelId : null;
        const { error } = await supabaseAdmin.from('votaciones_jueces')
            .insert(filas.map(f => ({ ...f, id_evento: evento.id, juez_id: juezId, ...(panelId ? { panel_id: panelId } : {}) })));
        if (error?.code === '23505') return rechazar(409, yaEnviada);
        if (error) throw error;

        res.json({ estado: true, mensaje: 'Boleta enviada a la mesa de cómputo.' });
    } catch (error) {
        console.error('Error enviando boleta digital:', error.message);
        res.status(500).json({ estado: false, mensaje: 'No se pudo enviar. Intenta de nuevo o entrega la boleta de papel.' });
    }
};

module.exports = { armarBoletas, filasDeVoto, verBoleta, enviarBoleta, verBoletasPapel, verBoletaAbsoluto };
