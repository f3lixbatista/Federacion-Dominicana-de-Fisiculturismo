// La base rechaza crear paneles desde el navegador (RLS), también al administrador, así que se hace
// por el servidor. Las rutas exigen rol admin.
const { supabaseAdmin } = require('../config/supabase');
const { listarJuecesDePanel } = require('../services/funcionesService');

const CANTIDADES = [3, 5, 7, 9, 11];

const fallo = (res, error, donde) => {
    console.error(`Error en paneles (${donde}):`, error.message);
    res.status(500).json({ ok: false, error: 'No se pudo completar: ' + error.message });
};

// Página única para armar los paneles y sus sillas, disponible en cualquier estado del evento
// (un juez puede cambiar en pleno show, y la Preparación ya no se puede reabrir).
const verPaginaPaneles = async (req, res) => {
    try {
        const [{ data: evento, error }, jueces] = await Promise.all([
            supabaseAdmin.from('eventos').select('id, nombre, estado').eq('id', req.params.id).single(),
            listarJuecesDePanel()
        ]);
        if (error || !evento) return res.redirect('/eventos');
        res.render('eventos/paneles_jueces', { evento, juecesDisponibles: jueces });
    } catch (error) {
        console.error('Error en la página de paneles:', error.message);
        res.status(500).send('No se pudo cargar la página de jueces y paneles.');
    }
};

const listarPaneles = async (req, res) => {
    try {
        const { data: paneles, error } = await supabaseAdmin
            .from('paneles_jueces')
            .select('id, numero_panel, cantidad_jueces, panel_sillas_jueces(numero_silla, juez_id)')
            .eq('id_evento', req.params.id)
            .order('numero_panel', { ascending: true });
        if (error) throw error;
        res.json({
            ok: true,
            paneles: paneles.map(({ panel_sillas_jueces, ...p }) => ({
                ...p,
                sillas: Object.fromEntries((panel_sillas_jueces || []).map(s => [s.numero_silla, s.juez_id]))
            }))
        });
    } catch (error) {
        fallo(res, error, 'listar');
    }
};

const crearPanel = async (req, res) => {
    const numero = Number(req.body.numero);
    const cantidad = Number(req.body.cantidad);
    if (!Number.isInteger(numero) || numero < 1 || !CANTIDADES.includes(cantidad)) {
        return res.status(400).json({ ok: false, error: 'Indica el número del panel y la cantidad de jueces.' });
    }
    try {
        const { error } = await supabaseAdmin
            .from('paneles_jueces')
            .insert({ id_evento: req.params.id, numero_panel: numero, cantidad_jueces: cantidad });
        if (error?.code === '23505') return res.status(409).json({ ok: false, error: `El panel ${numero} ya existe en este evento.` });
        if (error) throw error;
        res.json({ ok: true });
    } catch (error) {
        fallo(res, error, 'crear');
    }
};

// Reemplaza las sillas del panel. La silla central queda como Presidente de Mesa.
const guardarSillas = async (req, res) => {
    const { id, panelId } = req.params;
    const pedidas = Array.isArray(req.body.sillas) ? req.body.sillas : [];
    const rechazar = (mensaje) => res.status(400).json({ ok: false, error: mensaje });
    try {
        const { data: panel, error: errPanel } = await supabaseAdmin
            .from('paneles_jueces').select('id, cantidad_jueces').eq('id', panelId).eq('id_evento', id).maybeSingle();
        if (errPanel) throw errPanel;
        if (!panel) return res.status(404).json({ ok: false, error: 'Ese panel no existe en este evento.' });

        const jueces = new Set((await listarJuecesDePanel()).map(j => j.id));
        const filas = pedidas.map(s => ({ panel_id: panel.id, juez_id: s.juezId, numero_silla: Number(s.silla) }));
        if (!filas.length) return rechazar('Asigna al menos un juez antes de guardar.');
        if (filas.some(f => !Number.isInteger(f.numero_silla) || f.numero_silla < 1 || f.numero_silla > panel.cantidad_jueces)) return rechazar('Hay una silla que no es de este panel.');
        if (filas.some(f => !jueces.has(f.juez_id))) return rechazar('Una de las personas no está marcada como juez.');
        if (new Set(filas.map(f => f.juez_id)).size !== filas.length) return rechazar('Un mismo juez está en dos sillas de este panel.');
        if (new Set(filas.map(f => f.numero_silla)).size !== filas.length) return rechazar('Una silla está repetida.');

        const centro = Math.ceil(panel.cantidad_jueces / 2);
        const borrar = await supabaseAdmin.from('panel_sillas_jueces').delete().eq('panel_id', panel.id);
        if (borrar.error) throw borrar.error;
        const { error } = await supabaseAdmin
            .from('panel_sillas_jueces')
            .insert(filas.map(f => ({ ...f, es_presidente: f.numero_silla === centro })));
        if (error) throw error;
        res.json({ ok: true, presidente: filas.some(f => f.numero_silla === centro) ? centro : null });
    } catch (error) {
        fallo(res, error, 'sillas');
    }
};

module.exports = { verPaginaPaneles, listarPaneles, crearPanel, guardarSillas };
