// Comparación Top 5: lo que marcan los jueces, del más votado al menos votado.
const { unirPorDorsal } = require('./dorsalService');

// En parejas se cuenta cada juez una sola vez aunque haya marcado a los dos.
function ordenarTop5(competidores, votos) {
    const porDorsal = [...competidores].sort((a, b) => (a.numero_atleta || 0) - (b.numero_atleta || 0));
    return unirPorDorsal(porDorsal).map(g => {
        const ids = new Set(g.miembros.map(m => m.atleta_id));
        return {
            atleta_id: g.atleta_id,
            ids: [...ids],
            dorsal: g.numero_atleta,
            nombre: g.atletas?.nombre || '—',
            foto_url: g.foto_atletica_url || null,
            votos: new Set(votos.filter(v => ids.has(v.atleta_id)).map(v => v.juez_id)).size
        };
    }).sort((a, b) => b.votos - a.votos || (a.dorsal || 0) - (b.dorsal || 0));
}

// Solo importa el empate del 5.º con alguien que quedaría fuera. Ahí se le sugiere al presidente llamar
// únicamente a los que están por encima de ese empate (normalmente 4).
function corteTop5(ordenados) {
    const conVotos = ordenados.filter(a => a.votos);
    const empateEnCorte = conVotos.length > 5 && conVotos[5].votos === conVotos[4].votos;
    return {
        top: conVotos.slice(0, 5),
        empateEnCorte,
        sugeridos: empateEnCorte ? conVotos.filter(a => a.votos > conVotos[4].votos) : []
    };
}

module.exports = { ordenarTop5, corteTop5 };
