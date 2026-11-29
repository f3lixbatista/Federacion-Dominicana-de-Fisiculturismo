// Boleta digital híbrida: el juez firma la de papel (la oficial) y la transcribe aquí.
// La RLS de votaciones_jueces exige MFA y no hay pantalla para activarlo; por decisión del administrador
// el voto entra por el servidor sin MFA. Por eso aquí se valida todo: silla, atletas, puestos y un solo envío.
const { supabaseAdmin } = require('../config/supabase');
const { panelesDelEvento } = require('../services/panelesService');
const { programaInicial } = require('./programaController');
const { agruparAbsolutos } = require('./absolutosController');
const { resolverFaseAutomatica } = require('../services/votingService');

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

    const bloques = [...programaInicial(categorias, cronograma), ...programaInicial(categorias, [])];
    const boletas = new Map();
    bloques.filter(b => b.evento_cat_id && porId.has(b.evento_cat_id) && b.fase).forEach(b => {
        const cat = porId.get(b.evento_cat_id);
        const fase = b.fase === 'final' ? (Number(b.round) === 2 ? 'final_r2' : 'final_r1') : b.fase;
        const id = `${cat.id}:${fase}`;
        if (boletas.has(id)) return;
        const auto = resolverFaseAutomatica(cat.competidores);
        const inicial = auto === 'final_r1' ? 'final' : auto;
        const atletas = porDorsal(filas[cat.id]);
        const avanza = NIVEL[b.fase] > NIVEL[inicial];
        boletas.set(id, {
            id, fase, titulo: cat.nombre, etiqueta: ETIQUETA[fase], atletas,
            puestos: avanza ? Math.min(atletas.length, b.fase === 'semifinal' ? 15 : 6) : atletas.length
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

async function _datos(idEvento, juezId) {
    const [evento, cats, comps, votos, paneles] = await Promise.all([
        supabaseAdmin.from('eventos').select('id, nombre, estado, cronograma_mc').eq('id', idEvento).single(),
        supabaseAdmin.from('eventos_categorias')
            .select('id, orden_secuencia_categoria, estatus_logistica, categorias(nombre, disciplina, modalidad, division)')
            .eq('evento_id', idEvento)
            .order('orden_secuencia_categoria', { ascending: true }),
        supabaseAdmin.from('competidores')
            .select('id, evento_cat_id, atleta_id, numero_atleta, posicion_final, es_ganador_absoluto, atletas(nombre)')
            .eq('id_evento', idEvento)
            .eq('estatus_pesaje', 'aprobado'),
        supabaseAdmin.from('votaciones_jueces')
            .select('evento_cat_id, atleta_id, posicion_asignada, fase_competencia')
            .eq('id_evento', idEvento)
            .eq('juez_id', juezId),
        panelesDelEvento(idEvento)
    ]);
    const error = evento.error || cats.error || comps.error || votos.error;
    if (error) throw error;

    const sillas = paneles.flatMap(p => p.jueces.filter(j => j.id === juezId).map(j => ({ panelId: p.id, panel: p.numero, silla: j.silla })));
    return {
        evento: evento.data,
        sillas,
        votos: votos.data,
        boletas: armarBoletas(cats.data, comps.data, evento.data.cronograma_mc || [])
    };
}

const verBoleta = async (req, res) => {
    try {
        const { evento, sillas, votos, boletas } = await _datos(req.params.id, res.locals.user.id);
        const lista = boletas.map(b => ({ ...b, enviada: votosDe(b, votos).length > 0 }));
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
        const boleta = boletas.find(b => b.id === req.body.boleta);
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

module.exports = { armarBoletas, filasDeVoto, verBoleta, enviarBoleta };
