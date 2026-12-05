// Calificación de jueces. Cada voto se compara con el resultado del panel calculado SIN el voto de
// ese juez, para que nadie gane puntos por haber influido en el resultado. No guarda nada: sale de los votos.
const { calcularPosicionesFinales } = require('./votingService');
const { elegirPanel } = require('./panelesService');

const MIN_ATLETAS = 5;
const MIN_COLEGAS = 3;
const PUNTOS_POR_DISTANCIA = [10, 6, 3];
const CUPO = { eliminatoria: 15, semifinal: 6 };
const FASES = ['eliminatoria', 'semifinal', 'final_r1', 'final_r2'];
const ETIQUETA = { eliminatoria: 'Eliminatoria', semifinal: 'Semifinal', final_r1: 'Final', final_r2: 'Final · Round 2', absoluto: 'Absoluto' };
const BLOQUES = ['Physique', 'Muscular', 'Wellness', 'Bikini', 'Culturismo', 'Mixed Pairs'];

// El orden importa: «Muscular Men's Physique» y «Men's Classic Physique» también dicen Physique,
// y «Women's Fit Model» contiene «men's Fit Model» si no se exige el inicio de palabra.
function bloqueDe(disciplina) {
    const d = String(disciplina || '');
    if (/muscular/i.test(d)) return 'Muscular';
    if (/pairs|parejas/i.test(d)) return 'Mixed Pairs';
    if (/\bmen['’]?s fit ?model/i.test(d)) return 'Physique';
    if (/wellness/i.test(d)) return 'Wellness';
    if (/bikini|fit ?model/i.test(d)) return 'Bikini';
    if (/classic|bodybuilding|fisicultur|culturis/i.test(d)) return 'Culturismo';
    if (/physique/i.test(d)) return 'Physique';
    return 'Otras';
}

const redondear = (n) => Math.round(n * 10) / 10;
const sumar = (lista, campo) => lista.reduce((s, x) => s + (x[campo] || 0), 0);

function total(lista) {
    const puntos = sumar(lista, 'puntos');
    const maximo = sumar(lista, 'maximo');
    return { puntos, maximo, nota: maximo ? redondear(100 * puntos / maximo) : null };
}

// Puestos que ocupa cada número según los demás jueces; los empatados exactos comparten el rango.
function rangosSin(boletas, juez) {
    const porDorsal = {};
    boletas.forEach((suya, id) => { if (id !== juez) suya.forEach((puesto, dorsal) => (porDorsal[dorsal] ||= []).push(puesto)); });
    const orden = calcularPosicionesFinales(porDorsal);
    const marca = (x) => `${x.puntos}:${x._hist.join()}`;
    const rangos = new Map();
    orden.forEach((x, i) => {
        const compartido = i > 0 && marca(orden[i - 1]) === marca(x) ? rangos.get(Number(orden[i - 1].atleta_id)) : null;
        if (compartido) compartido[1] = i + 1;
        rangos.set(Number(x.atleta_id), compartido || [i + 1, i + 1]);
    });
    return rangos;
}

// boletas: Map juez → Map número → puesto. Devuelve null si no hay con quién comparar.
function calificarRonda(fase, boletas, juez) {
    const suya = boletas.get(juez);
    if (!suya || boletas.size - 1 < MIN_COLEGAS) return null;
    const panel = rangosSin(boletas, juez);
    const marcados = [...suya].filter(([dorsal]) => panel.has(dorsal));

    if (CUPO[fase]) {
        const cupo = Math.min(CUPO[fase], panel.size);
        const filas = [...panel].map(([dorsal, rango]) => {
            const puesto = suya.get(dorsal) ?? null;
            const loPaso = puesto != null && puesto <= cupo;
            const pasa = rango[0] <= cupo;
            return { dorsal, puesto, panel: rango, loPaso, pasa, puntos: loPaso && pasa ? 10 : 0 };
        }).filter(f => f.loPaso || f.pasa);
        const aciertos = filas.filter(f => f.puntos).length;
        return { tipo: 'clasificacion', cupo, filas, aciertos, puntos: aciertos * 10, maximo: cupo * 10 };
    }

    // Con dos atletas no hay aproximación: se acierta o no.
    const porDistancia = (diferencia) => panel.size === 2 && diferencia ? 0 : PUNTOS_POR_DISTANCIA[diferencia] || 0;

    if (fase === 'absoluto') {
        const mejor = marcados.filter(([dorsal]) => panel.get(dorsal)[0] === 1).sort((a, b) => a[1] - b[1])[0];
        if (!mejor) return null;
        const [dorsal, puesto] = mejor;
        const puntos = puesto === 1 ? 20 : porDistancia(puesto - 1);
        return { tipo: 'absoluto', filas: [{ dorsal, puesto, panel: panel.get(dorsal), diferencia: puesto - 1, puntos, campeon: true }], puntos, maximo: 20, campeon: puesto === 1 };
    }

    const filas = marcados.map(([dorsal, puesto]) => {
        const rango = panel.get(dorsal);
        const diferencia = Math.max(rango[0] - puesto, puesto - rango[1], 0);
        return { dorsal, puesto, panel: rango, diferencia, puntos: porDistancia(diferencia), campeon: rango[0] === 1 };
    });
    // Acertar el campeón vale doble: ese atleta puntúa sobre 20.
    const acertado = filas.find(f => f.puesto === 1 && f.campeon);
    if (acertado) acertado.puntos *= 2;
    return {
        tipo: 'final', filas, campeon: !!acertado, puntos: sumar(filas, 'puntos'), maximo: filas.length * 10 + 10,
        exactos: filas.filter(f => !f.diferencia).length, lejos: filas.filter(f => f.diferencia >= 2).length
    };
}

function boletasPorJuez(votos, dorsalDe, paneles) {
    const sillas = new Set((elegirPanel(paneles, { votos })?.jueces || []).map(j => j.id));
    const propios = votos.filter(v => sillas.has(v.juez_id));
    const porJuez = new Map();
    (propios.length ? propios : votos).forEach(v => {
        const dorsal = dorsalDe.get(v.atleta_id);
        if (dorsal == null) return;
        if (!porJuez.has(v.juez_id)) porJuez.set(v.juez_id, new Map());
        porJuez.get(v.juez_id).set(dorsal, v.posicion_asignada);
    });
    return porJuez;
}

// Una mesa es una categoría, o los campeones de un absoluto.
function calificarMesa({ clave, titulo, bloque, filas, votos, fases, lugarOficial, paneles }) {
    const oficial = new Map(filas.filter(f => lugarOficial(f) != null).map(f => [f.numero_atleta, lugarOficial(f)]));
    const oficializada = oficial.size > 0;
    const dorsalDe = new Map(filas.map(f => [f.atleta_id, f.numero_atleta]));
    const nombres = new Map();
    filas.forEach(f => {
        const previo = nombres.get(f.numero_atleta);
        const nombre = f.atletas?.nombre || 'Atleta';
        nombres.set(f.numero_atleta, previo && !previo.includes(nombre) ? `${previo} / ${nombre}` : previo || nombre);
    });
    const atletas = nombres.size;

    const rondas = fases.map(fase => {
        const porJuez = boletasPorJuez(votos.filter(v => v.fase_competencia === fase), dorsalDe, paneles);
        const jueces = new Map();
        porJuez.forEach((_, juez) => {
            const r = calificarRonda(fase, porJuez, juez);
            if (r) jueces.set(juez, { ...r, suyos: porJuez.get(juez) });
        });
        return { fase, etiqueta: ETIQUETA[fase], jueces };
    }).filter(r => r.jueces.size);

    const porJuez = new Map();
    rondas.forEach(r => r.jueces.forEach((resultado, juez) => {
        if (!porJuez.has(juez)) porJuez.set(juez, []);
        porJuez.get(juez).push(resultado);
    }));
    porJuez.forEach((lista, juez) => porJuez.set(juez, total(lista)));

    return { clave, titulo, bloque, atletas, grande: atletas >= MIN_ATLETAS, oficializada, rondas, porJuez, nombres, oficial };
}

// competidores: los aprobados del evento con atletas(nombre). boletas: las de la boleta digital.
function calificarEvento({ eventosCategorias, competidores, votos, paneles, boletas }) {
    const normales = boletas.filter(b => !b.desempate && b.fase !== 'absoluto');
    const orden = new Map();
    normales.forEach((b, i) => { const catId = b.id.split(':')[0]; if (!orden.has(catId)) orden.set(catId, i); });

    const mesas = eventosCategorias.filter(ec => orden.has(ec.id)).sort((a, b) => orden.get(a.id) - orden.get(b.id)).map(ec => {
        const filas = competidores.filter(c => c.evento_cat_id === ec.id && c.numero_atleta);
        return calificarMesa({
            clave: ec.id,
            titulo: ec.categorias?.nombre || 'Categoría',
            bloque: bloqueDe(ec.categorias?.disciplina),
            filas,
            votos: votos.filter(v => v.evento_cat_id === ec.id),
            fases: FASES,
            lugarOficial: (f) => f.posicion_final,
            paneles
        });
    });

    const disciplinaDe = new Map(eventosCategorias.map(ec => [ec.id, ec.categorias?.disciplina]));
    const absolutos = boletas.filter(b => b.fase === 'absoluto' && !b.desempate).map(b => {
        const miembros = b.atletas.flatMap(a => a.miembros);
        const catIds = new Set(miembros.map(m => m.eventoCatId));
        const filas = competidores.filter(c => miembros.some(m => m.eventoCatId === c.evento_cat_id && m.atletaId === c.atleta_id));
        return calificarMesa({
            clave: b.id,
            titulo: `Absoluto — ${b.titulo}`,
            bloque: bloqueDe(disciplinaDe.get(miembros[0]?.eventoCatId)),
            filas,
            votos: votos.filter(v => catIds.has(v.evento_cat_id)),
            fases: ['absoluto'],
            lugarOficial: (f) => f.es_ganador_absoluto ? 1 : null,
            paneles
        });
    });

    return [...mesas, ...absolutos];
}

// Notas de un juez en las mesas dadas: por categoría, por bloque y general.
function resumenDeJuez(mesas, juez) {
    const propias = mesas.filter(m => m.porJuez.has(juez));
    const rondas = propias.flatMap(m => m.rondas.map(r => r.jueces.get(juez)).filter(Boolean));
    const finales = rondas.filter(r => r.tipo !== 'clasificacion');
    const posiciones = rondas.filter(r => r.tipo === 'final');
    return {
        general: total(propias.map(m => m.porJuez.get(juez))),
        bloques: Object.fromEntries([...BLOQUES, 'Otras'].map(b => [b, total(propias.filter(m => m.bloque === b).map(m => m.porJuez.get(juez)))])),
        categorias: propias.length,
        rondas: rondas.length,
        campeon: { aciertos: finales.filter(r => r.campeon).length, de: finales.length },
        exactos: { aciertos: sumar(posiciones, 'exactos'), de: posiciones.reduce((s, r) => s + r.filas.length, 0) },
        lejos: sumar(posiciones, 'lejos')
    };
}

module.exports = { MIN_ATLETAS, BLOQUES, bloqueDe, rangosSin, calificarRonda, calificarEvento, resumenDeJuez };
