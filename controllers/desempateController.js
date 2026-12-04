// Petición y cancelación manual de desempates desde la Mesa de Cómputo (categoría o absoluto). Lo normal
// es que salgan solos al completarse la ronda; esto cubre, por ejemplo, a un juez que no entregó.
const { supabaseAdmin } = require('../config/supabase');
const { SIN_MARCA, codigoDesempate, leerDesempate, cargarMesa } = require('../services/desempateService');

const pedirDesempate = async (req, res) => {
    const { fase } = req.body;
    const lugar = Number(req.body.lugar);
    const dorsales = [...new Set([].concat(req.body.dorsales || []).map(Number))];
    const rechazar = (codigo, mensaje) => res.status(codigo).json({ estado: false, mensaje });
    const codigo = codigoDesempate(fase, lugar);
    if (!leerDesempate(codigo) || lugar < 1 || dorsales.length < 2) return rechazar(400, 'Desempate incompleto o no válido.');

    try {
        const mesa = await cargarMesa(req.body);
        if (!mesa) return rechazar(400, 'No hay competidores en esta mesa.');
        const { data: evento, error: errEv } = await supabaseAdmin.from('eventos').select('estado').eq('id', mesa.idEvento).single();
        if (errEv) throw errEv;
        if (evento.estado !== 'en_progreso') return rechazar(409, 'La competencia no está en curso.');
        if (mesa.oficializado) return rechazar(409, 'Esta mesa ya está oficializada.');

        const elegidas = mesa.filas.filter(f => dorsales.includes(f.numero_atleta));
        if (dorsales.some(d => !elegidas.some(f => f.numero_atleta === d))) return rechazar(400, 'Algún número no está en esta mesa.');
        const ocupada = elegidas.find(f => leerDesempate(f.fase_actual) && f.fase_actual !== codigo);
        if (ocupada) return rechazar(409, `El #${ocupada.numero_atleta} ya tiene otro desempate pendiente. Cancélalo primero.`);

        const soltar = await supabaseAdmin.from('competidores').update({ fase_actual: SIN_MARCA })
            .in('evento_cat_id', mesa.catIds).eq('fase_actual', codigo);
        if (soltar.error) throw soltar.error;
        // Al pedirlo de nuevo los jueces votan desde cero.
        const borrar = await supabaseAdmin.from('votaciones_jueces').delete()
            .in('evento_cat_id', mesa.catIds).eq('fase_competencia', codigo);
        if (borrar.error) throw borrar.error;
        const marcar = await supabaseAdmin.from('competidores').update({ fase_actual: codigo }).in('id', elegidas.map(f => f.id));
        if (marcar.error) throw marcar.error;

        res.json({ estado: true, mensaje: `Desempate enviado a la boleta de los jueces: ${dorsales.sort((a, b) => a - b).map(d => '#' + d).join(', ')}.` });
    } catch (error) {
        console.error('Error pidiendo desempate:', error.message);
        res.status(500).json({ estado: false, mensaje: error.message });
    }
};

const cancelarDesempate = async (req, res) => {
    const { codigo } = req.body;
    const datos = leerDesempate(codigo);
    if (!datos) return res.status(400).json({ estado: false, mensaje: 'Desempate no válido.' });
    try {
        const mesa = await cargarMesa({ ...req.body, fase: datos.fase });
        if (!mesa) return res.status(400).json({ estado: false, mensaje: 'No hay competidores en esta mesa.' });
        const { error } = await supabaseAdmin.from('competidores').update({ fase_actual: SIN_MARCA })
            .in('evento_cat_id', mesa.catIds).eq('fase_actual', codigo);
        if (error) throw error;
        res.json({ estado: true, mensaje: 'Desempate cancelado: vale el orden del cómputo.' });
    } catch (error) {
        console.error('Error cancelando desempate:', error.message);
        res.status(500).json({ estado: false, mensaje: error.message });
    }
};

module.exports = { pedirDesempate, cancelarDesempate };
