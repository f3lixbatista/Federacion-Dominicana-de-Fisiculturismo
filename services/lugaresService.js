// Quien no pasó a la final no tiene posicion_final: conserva el lugar de la última ronda que disputó.
// Se calcula al mostrar los resultados; no se guarda.
const { supabaseAdmin } = require('../config/supabase');
const { leerTodo } = require('./consultasService');
const { panelesDelEvento, elegirPanel } = require('./panelesService');
const { calcularPosicionesFinales } = require('./votingService');
const { leerDesempate, resolverDesempate } = require('./desempateService');

const RONDAS_PREVIAS = ['semifinal', 'eliminatoria'];

const claveLugar = (eventoCatId, numero) => `${eventoCatId}:${numero}`;

// Números de una ronda, de mejor a peor, respetando lo que haya decidido un desempate.
function _ordenDeRonda(fase, votos, dorsalDe, paneles) {
    const deLaRonda = votos.filter(v => v.fase_competencia === fase);
    if (!deLaRonda.length) return [];
    const sillas = new Set((elegirPanel(paneles, { votos: deLaRonda })?.jueces || []).map(j => j.id));
    const propios = deLaRonda.filter(v => sillas.has(v.juez_id));

    const porDorsal = new Map();
    (propios.length ? propios : deLaRonda).forEach(v => {
        const dorsal = dorsalDe.get(v.atleta_id);
        if (dorsal == null) return;
        if (!porDorsal.has(dorsal)) porDorsal.set(dorsal, new Map());
        porDorsal.get(dorsal).set(v.juez_id, v.posicion_asignada);
    });
    const orden = calcularPosicionesFinales(Object.fromEntries([...porDorsal].map(([d, m]) => [d, [...m.values()]])))
        .map(r => ({ dorsal: Number(r.atleta_id), marca: `${r.puntos}:${r._hist.join()}` }));

    new Set(votos.map(v => v.fase_competencia).filter(f => leerDesempate(f)?.fase === fase)).forEach(codigo => {
        const decididos = resolverDesempate(votos.filter(v => v.fase_competencia === codigo && dorsalDe.has(v.atleta_id))
            .map(v => ({ dorsal: dorsalDe.get(v.atleta_id), posicion: v.posicion_asignada }))).orden;
        const sitios = decididos.map(d => orden.findIndex(x => x.dorsal === d)).filter(i => i >= 0).sort((a, b) => a - b);
        const enOrden = decididos.map(d => orden.find(x => x.dorsal === d)).filter(Boolean);
        sitios.forEach((sitio, i) => { orden[sitio] = { ...enOrden[i], marca: `${codigo}:${i}` }; });
    });
    return orden;
}

// filas y votos de UNA categoría. Devuelve número → lugar de quienes quedaron fuera de la final.
function lugaresDeCategoria(filas, votos, paneles) {
    const lugares = new Map();
    const conPosicion = filas.filter(f => f.posicion_final != null);
    if (!conPosicion.length) return lugares;
    const pendientes = new Set(filas.filter(f => f.posicion_final == null && f.numero_atleta != null).map(f => f.numero_atleta));
    const dorsalDe = new Map(filas.map(f => [f.atleta_id, f.numero_atleta]));
    let siguiente = Math.max(...conPosicion.map(f => f.posicion_final)) + 1;

    RONDAS_PREVIAS.forEach(fase => {
        let anterior = null;
        _ordenDeRonda(fase, votos, dorsalDe, paneles).forEach((x, i) => {
            if (!pendientes.delete(x.dorsal)) return;
            const lugar = anterior?.marca === x.marca ? anterior.lugar : Math.max(i + 1, siguiente);
            lugares.set(x.dorsal, lugar);
            siguiente = lugar + 1;
            anterior = { marca: x.marca, lugar };
        });
    });
    return lugares;
}

// filas: competidores del evento (evento_cat_id, atleta_id, numero_atleta, posicion_final).
async function lugaresSinFinal(idEvento, filas) {
    const porCategoria = new Map();
    filas.forEach(f => {
        if (!porCategoria.has(f.evento_cat_id)) porCategoria.set(f.evento_cat_id, []);
        porCategoria.get(f.evento_cat_id).push(f);
    });
    const catIds = [...porCategoria]
        .filter(([, lista]) => lista.some(f => f.posicion_final != null) && lista.some(f => f.posicion_final == null))
        .map(([catId]) => catId);
    if (!catIds.length) return new Map();

    const [votos, paneles] = await Promise.all([
        leerTodo(() => supabaseAdmin.from('votaciones_jueces')
            .select('id, evento_cat_id, atleta_id, juez_id, posicion_asignada, panel_id, fase_competencia')
            .in('evento_cat_id', catIds)),
        panelesDelEvento(idEvento)
    ]);

    const lugares = new Map();
    catIds.forEach(catId => {
        lugaresDeCategoria(porCategoria.get(catId), votos.filter(v => v.evento_cat_id === catId), paneles)
            .forEach((lugar, numero) => lugares.set(claveLugar(catId, numero), lugar));
    });
    return lugares;
}

module.exports = { claveLugar, lugaresDeCategoria, lugaresSinFinal };
