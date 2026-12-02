// El programa general del evento se guarda en eventos.cronograma_mc (lo leen el Monitor MC y Backstage)
// y es independiente del orden de salida: guardarlo nunca toca dorsales ni eventos_categorias.
const { supabaseAdmin } = require('../config/supabase');
const { resolverFaseAutomatica } = require('../services/votingService');

const FASES = { eliminatoria: 'Eliminatoria', semifinal: 'Semifinal', final: 'Final' };
const NIVEL = { eliminatoria: 0, semifinal: 1, final: 2 };
const TIPOS_ACTIVIDAD = ['Protocolo', 'Apertura', 'Premiación', 'Receso', 'Artístico', 'Actividad'];
const EN_TARIMA = ['abierta activa', 'abierta exhibicion', 'exhibicion'];
const CATEGORIAS_INVITADO = {
    juez_no_panel: 'Juez (fuera del panel)',
    staff: 'Staff',
    patrocinador: 'Patrocinador',
    personalidad: 'Personalidad'
};

const faseInicial = (competidores) => {
    const fase = resolverFaseAutomatica(competidores);
    return fase === 'final_r1' ? 'final' : fase;
};
const tieneRounds = (nombre) => /fit model/i.test(nombre);

function programaInicial(categorias, guardado) {
    const porId = new Map(categorias.map(c => [c.id, c]));
    const vigentes = guardado.filter(b => b.tipo !== 'Categoría' || porId.has(b.evento_cat_id));
    const presentes = new Set(vigentes.filter(b => b.tipo === 'Categoría').map(b => b.evento_cat_id));
    const primera = (cat) => {
        const fase = faseInicial(cat.competidores);
        return { tipo: 'Categoría', evento_cat_id: cat.id, fase, round: fase === 'final' && tieneRounds(cat.nombre) ? 1 : null };
    };
    const siguientes = (cat) => {
        const fase = faseInicial(cat.competidores);
        const rounds = tieneRounds(cat.nombre);
        const lista = [];
        if (fase === 'eliminatoria') lista.push({ fase: 'semifinal', round: null });
        if (fase !== 'final') lista.push({ fase: 'final', round: rounds ? 1 : null });
        if (rounds) lista.push({ fase: 'final', round: 2 });
        return lista.map(s => ({ tipo: 'Categoría', evento_cat_id: cat.id, ...s }));
    };

    if (vigentes.some(b => b.fase)) {
        const faltan = categorias.filter(c => !presentes.has(c.id));
        return [...vigentes, ...faltan.map(primera), ...faltan.flatMap(siguientes)];
    }

    // Programa heredado de la oficialización (sin fases): se respeta dónde estaba cada actividad.
    const base = vigentes.map(b => b.tipo === 'Categoría' ? primera(porId.get(b.evento_cat_id)) : b);
    const faltan = categorias.filter(c => !presentes.has(c.id));
    return [...base, ...faltan.map(primera), ...categorias.flatMap(siguientes)];
}

function normalizarPrograma(bloques, categorias) {
    const porId = new Map(categorias.map(c => [c.id, c]));
    return bloques.map((b, i) => {
        if (b.evento_cat_id) {
            const cat = porId.get(b.evento_cat_id);
            if (!cat || !FASES[b.fase]) throw new Error(`El bloque ${i + 1} tiene una categoría o fase no válida.`);
            const round = [1, 2].includes(Number(b.round)) ? Number(b.round) : null;
            const avanza = NIVEL[b.fase] > NIVEL[faseInicial(cat.competidores)];
            return {
                tipo: 'Categoría',
                evento_cat_id: cat.id,
                categoria: cat.nombre,
                fase: b.fase,
                round,
                top: avanza ? (b.fase === 'semifinal' ? 15 : 6) : null,
                nombre: `${cat.nombre} — ${FASES[b.fase]}${round ? ` · Round ${round}` : ''}`,
                orden: i + 1
            };
        }
        const nombre = String(b.nombre || '').trim().slice(0, 150);
        if (!nombre) throw new Error(`La actividad ${i + 1} no tiene descripción.`);
        return { tipo: TIPOS_ACTIVIDAD.includes(b.tipo) ? b.tipo : 'Actividad', nombre, orden: i + 1 };
    });
}

async function _datosPrograma(eventoId) {
    const [evento, cats, comps] = await Promise.all([
        supabaseAdmin.from('eventos').select('id, nombre, cronograma_mc').eq('id', eventoId).single(),
        supabaseAdmin.from('eventos_categorias')
            .select('id, orden_secuencia_categoria, categorias(nombre)')
            .eq('evento_id', eventoId)
            .in('estatus_logistica', EN_TARIMA)
            .order('orden_secuencia_categoria', { ascending: true }),
        supabaseAdmin.from('competidores')
            .select('id, evento_cat_id, numero_atleta')
            .eq('id_evento', eventoId)
            .eq('estatus_pesaje', 'aprobado')
    ]);
    const error = evento.error || cats.error || comps.error;
    if (error) throw error;

    // Se cuentan dorsales y no personas: una pareja es un solo competidor.
    const dorsales = {};
    comps.data.forEach(c => (dorsales[c.evento_cat_id] ||= new Set()).add(c.numero_atleta ?? c.id));
    const categorias = cats.data
        .map(c => ({ id: c.id, nombre: c.categorias?.nombre || 'Categoría', competidores: dorsales[c.id]?.size || 0 }))
        .filter(c => c.competidores > 0);

    return { evento: evento.data, categorias };
}

const verEditorPrograma = async (req, res) => {
    try {
        const [{ evento, categorias }, invitados] = await Promise.all([
            _datosPrograma(req.params.id),
            supabaseAdmin.from('programa_invitados')
                .select('id, categoria, nombre, detalle')
                .eq('evento_id', req.params.id)
                .order('orden', { ascending: true })
        ]);
        if (invitados.error) throw invitados.error;
        const guardado = evento.cronograma_mc || [];
        res.render('eventos/programa_editor', {
            evento,
            categorias,
            bloques: programaInicial(categorias, guardado),
            propuestaInicial: programaInicial(categorias, []),
            sinGuardar: !guardado.some(b => b.fase),
            tiposActividad: TIPOS_ACTIVIDAD,
            invitados: invitados.data,
            categoriasInvitado: CATEGORIAS_INVITADO
        });
    } catch (error) {
        console.error('Error en editor de programa:', error.message);
        res.status(500).send('Error cargando el programa del evento.');
    }
};

const guardarPrograma = async (req, res) => {
    const { bloques } = req.body;
    if (!Array.isArray(bloques) || bloques.length === 0) {
        return res.status(400).json({ estado: false, mensaje: 'El programa está vacío.' });
    }
    try {
        const { categorias } = await _datosPrograma(req.params.id);
        let programa;
        try {
            programa = normalizarPrograma(bloques, categorias);
        } catch (error) {
            return res.status(400).json({ estado: false, mensaje: error.message });
        }
        const { error } = await supabaseAdmin.from('eventos').update({ cronograma_mc: programa }).eq('id', req.params.id);
        if (error) throw error;
        res.json({ estado: true, mensaje: `Programa guardado (${programa.length} bloques).` });
    } catch (error) {
        console.error('Error guardando programa:', error.message);
        res.status(500).json({ estado: false, mensaje: 'No se pudo guardar el programa.' });
    }
};

// Los invitados se escriben por el servidor: la tabla solo admite lectura pública desde el navegador (migración 012).
const agregarInvitado = async (req, res) => {
    const categoria = String(req.body.categoria || '');
    const nombre = String(req.body.nombre || '').trim().slice(0, 120);
    const detalle = String(req.body.detalle || '').trim().slice(0, 120);
    if (!CATEGORIAS_INVITADO[categoria]) return res.status(400).json({ estado: false, mensaje: 'Categoría de invitado no válida.' });
    if (!nombre) return res.status(400).json({ estado: false, mensaje: 'Escribe un nombre.' });
    try {
        const { data: ultimo, error: errOrden } = await supabaseAdmin.from('programa_invitados')
            .select('orden')
            .eq('evento_id', req.params.id)
            .order('orden', { ascending: false, nullsFirst: false })
            .limit(1);
        if (errOrden) throw errOrden;

        const { data, error } = await supabaseAdmin.from('programa_invitados')
            .insert({ evento_id: req.params.id, categoria, nombre, detalle, orden: (ultimo[0]?.orden ?? 0) + 1 })
            .select('id, categoria, nombre, detalle')
            .single();
        if (error) throw error;
        res.json({ estado: true, invitado: data });
    } catch (error) {
        console.error('Error agregando invitado:', error.message);
        res.status(500).json({ estado: false, mensaje: 'No se pudo agregar el invitado.' });
    }
};

const eliminarInvitado = async (req, res) => {
    try {
        const { error } = await supabaseAdmin.from('programa_invitados')
            .delete()
            .eq('id', req.params.invitadoId)
            .eq('evento_id', req.params.id);
        if (error) throw error;
        res.json({ estado: true });
    } catch (error) {
        console.error('Error eliminando invitado:', error.message);
        res.status(500).json({ estado: false, mensaje: 'No se pudo eliminar el invitado.' });
    }
};

module.exports = { verEditorPrograma, guardarPrograma, agregarInvitado, eliminarInvitado, programaInicial, normalizarPrograma };
