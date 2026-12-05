// Rondas ya votadas de una categoría, calculadas con el mismo código que usa la pantalla de cómputo:
// una sola regla para lo que se opera y lo que se audita.
const CompuAlgo = require('../public/js/compu-algo');
const Desempate = require('../public/js/desempate');
const { leerDesempate, resolverDesempate, puntosDeRonda } = require('./desempateService');
const { elegirPanel, votosFueraDelPanel } = require('./panelesService');

const FASES = ['eliminatoria', 'semifinal', 'final_r1', 'final_r2'];
const ETIQUETA = { eliminatoria: 'Eliminatoria', semifinal: 'Semifinal', final_r1: 'Final — Ronda 1', final_r2: 'Final — Ronda 2 (acumulada)' };

const ultimaFaseVotada = (votos) => [...FASES].reverse().find(f => votos.some(v => v.fase_competencia === f)) || null;

const dorsales = (atletas) => new Map(atletas.flatMap(a => a.miembros.map(m => [m.atleta_id, a.numero_atleta])));

// Desempates que los jueces ya votaron; sus votos quedan aunque la petición se haya cerrado al oficializar.
// atletas: agrupados por dorsal.
function desempatesVotados(fase, atletas, votos) {
    const dorsalDe = dorsales(atletas);
    const porCodigo = {};
    votos.forEach(v => {
        if (leerDesempate(v.fase_competencia)?.fase !== fase || !dorsalDe.has(v.atleta_id)) return;
        // En parejas los dos reciben el mismo voto: cuenta una vez por juez y dorsal.
        (porCodigo[v.fase_competencia] ||= new Map()).set(`${v.juez_id}:${dorsalDe.get(v.atleta_id)}`, { dorsal: dorsalDe.get(v.atleta_id), posicion: v.posicion_asignada });
    });
    return Object.entries(porCodigo).map(([codigo, mapa]) => {
        const { orden, sigueEmpatado } = resolverDesempate([...mapa.values()]);
        return {
            codigo, lugar: leerDesempate(codigo).lugar, dorsales: orden, orden, sigueEmpatado, completo: true,
            boletas: new Set([...mapa.keys()].map(k => k.split(':')[0])).size
        };
    });
}

// Cuáles votos quita la regla de extremos, para tacharlos.
function _recortados(votos) {
    const presentes = votos.map((v, i) => ({ v, i })).filter(x => x.v != null);
    if (presentes.length < 5) return new Set();
    const orden = [...presentes].sort((a, b) => a.v - b.v || a.i - b.i);
    return new Set([orden[0].i, orden[orden.length - 1].i]);
}

// atletas: agrupados por dorsal; filas: los competidores de la categoría; votos: todos los de la categoría.
function calcularRonda({ fase, atletas, filas, votos, paneles }) {
    const juecesDe = (f) => {
        const propios = votos.filter(v => v.fase_competencia === f);
        return { propios, panel: elegirPanel(paneles, { votos: propios }) };
    };
    const { propios, panel } = juecesDe(fase);
    const jueces = panel?.jueces || [];
    const dorsalDe = dorsales(atletas);
    const marcados = new Map();
    propios.forEach(v => {
        const dorsal = dorsalDe.get(v.atleta_id);
        if (dorsal == null) return;
        if (!marcados.has(dorsal)) marcados.set(dorsal, new Map());
        marcados.get(dorsal).set(v.juez_id, v.posicion_asignada);
    });
    const r1 = fase === 'final_r2'
        ? puntosDeRonda({ fase: 'final_r1', filas, votos, jueces: (juecesDe('final_r1').panel?.jueces || []).map(j => j.id) })
        : {};

    const lista = [...marcados].map(([dorsal, suyos]) => {
        const porSilla = jueces.map(j => suyos.get(j.id) ?? null);
        const votosOriginales = porSilla.filter(Boolean);
        return { dorsal, porSilla, votosOriginales, puntos: CompuAlgo.calcular(votosOriginales).puntajeLimpio + (r1[dorsal] || 0) };
    }).filter(x => x.votosOriginales.length);

    const decididos = desempatesVotados(fase, atletas, votos);
    const aplicado = Desempate.aplicar(CompuAlgo.ordenarResultados(lista), decididos.filter(d => !d.sigueEmpatado));

    return {
        fase,
        etiqueta: ETIQUETA[fase],
        jueces,
        votosFuera: votosFueraDelPanel(panel, propios),
        conRonda1: fase === 'final_r2',
        decididos,
        empates: Desempate.empates(aplicado.lista, { resueltos: aplicado.resueltos }),
        filas: aplicado.lista.map(x => {
            const atleta = atletas.find(a => a.numero_atleta === x.dorsal);
            const recortados = _recortados(x.porSilla);
            return {
                dorsal: x.dorsal,
                nombre: atleta?.atletas?.nombre || '—',
                votos: x.porSilla.map((v, i) => ({ valor: v, recortado: recortados.has(i) })),
                r1: r1[x.dorsal] || 0,
                total: x.puntos,
                lugar: x.lugar,
                oficial: atleta?.posicion_final || null
            };
        })
    };
}

module.exports = { FASES, ultimaFaseVotada, desempatesVotados, calcularRonda };
