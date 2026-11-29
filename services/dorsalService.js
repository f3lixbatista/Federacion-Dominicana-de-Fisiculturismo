// En parejas los dos comparten dorsal y compiten como uno solo. Sin dorsal, cada fila va aparte.
const unirPorDorsal = (competidores) => {
    const grupos = new Map();
    (competidores || []).forEach(c => {
        const clave = c.numero_atleta ?? c;
        const grupo = grupos.get(clave);
        if (!grupo) return grupos.set(clave, { ...c, miembros: [c] });
        grupo.miembros.push(c);
        grupo.atletas = { ...grupo.atletas, nombre: grupo.miembros.map(m => m.atletas?.nombre).filter(Boolean).join(' / ') };
    });
    return [...grupos.values()];
};

module.exports = { unirPorDorsal };
