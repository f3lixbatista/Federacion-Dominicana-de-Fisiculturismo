// Los paneles repiten jueces (en la misma silla o en otra) y a veces solo cambia uno, así que cada
// mesa trabaja con UN panel: mostrar todos juntos duplica columnas y un voto puede contar dos veces.
const { supabaseAdmin } = require('../config/supabase');
const { tienePermiso } = require('./permisosService');

async function panelesDelEvento(idEvento) {
    const { data, error } = await supabaseAdmin
        .from('panel_sillas_jueces')
        .select('numero_silla, es_presidente, profiles(id, nombre), paneles_jueces!inner(id, numero_panel, id_evento)')
        .eq('paneles_jueces.id_evento', idEvento)
        .order('numero_silla', { ascending: true });
    if (error) throw error;

    const paneles = new Map();
    (data || []).filter(s => s.profiles).forEach(s => {
        const p = s.paneles_jueces;
        if (!paneles.has(p.id)) paneles.set(p.id, { id: p.id, numero: p.numero_panel, jueces: [] });
        paneles.get(p.id).jueces.push({ silla: s.numero_silla, id: s.profiles.id, nombre: s.profiles.nombre || 'Juez', presidente: !!s.es_presidente });
    });
    return [...paneles.values()].sort((a, b) => a.numero - b.numero);
}

// 1) el panel pedido; 2) el que mejor coincide con quienes ya votaron; 3) el que se venía usando; 4) el primero.
function elegirPanel(paneles, { pedido, preferido, votos = [] } = {}) {
    const porNumero = n => paneles.find(p => String(p.numero) === String(n));
    if (porNumero(pedido)) return porNumero(pedido);

    const votantes = [...new Set(votos.map(v => v.juez_id))];
    const puntaje = p => {
        const sillas = new Set(p.jueces.map(j => j.id));
        return votantes.reduce((s, id) => s + (sillas.has(id) ? 1 : -1), 0);
    };
    const marcados = p => votos.filter(v => v.panel_id === p.id).length;
    const preferencia = p => (String(p.numero) === String(preferido) ? 1 : 0);

    return [...paneles].sort((a, b) =>
        puntaje(b) - puntaje(a) || marcados(b) - marcados(a) || preferencia(b) - preferencia(a) || a.numero - b.numero
    )[0] || null;
}

const votosFueraDelPanel = (panel, votos) => {
    const sillas = new Set((panel?.jueces || []).map(j => j.id));
    return new Set(votos.map(v => v.juez_id).filter(id => !sillas.has(id))).size;
};

// Quien juzga no ve los votos de los demás. Quien opera la mesa (computo:editar) los necesita, aunque también juzgue.
const soloJuzga = (user, paneles) => !tienePermiso(user?.role, 'computo', 'editar')
    && (user?.role === 'juez' || !!user?.funciones?.includes('juez') || paneles.some(p => p.jueces.some(j => j.id === user?.id)));

module.exports = { panelesDelEvento, elegirPanel, votosFueraDelPanel, soloJuzga };
