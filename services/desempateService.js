// Desempate decidido por los jueces. La petición se marca en competidores.fase_actual (columna sin
// otro uso) y los votos entran en votaciones_jueces con esa misma marca como fase: nunca tocan los
// votos de la ronda, así que solo ordenan a los empatados dentro de los puestos que comparten.
const { supabaseAdmin } = require('../config/supabase');
const { calcularPosicionesFinales, resolverFaseAutomatica } = require('./votingService');
const { panelesDelEvento, elegirPanel } = require('./panelesService');
const { grupoAbsoluto } = require('./absolutosService');
const { leerTodo } = require('./consultasService');

const MARCA = /^desempate:(eliminatoria|semifinal|final_r1|final_r2|absoluto):(\d{1,2})$/;
const SIN_MARCA = 'inscripcion';
const RONDAS = ['eliminatoria', 'semifinal', 'final_r1', 'final_r2', 'absoluto'];
// Cuántos pasan a la ronda siguiente.
const CORTE = { semifinal: 6, eliminatoria: 15 };

const codigoDesempate = (fase, lugar) => `desempate:${fase}:${lugar}`;

function leerDesempate(texto) {
    const m = MARCA.exec(texto || '');
    return m ? { fase: m[1], lugar: Number(m[2]) } : null;
}

// votos: [{ dorsal, posicion }]. Misma regla del cómputo; si ni así se separan, sigue empatado.
function resolverDesempate(votos) {
    const porDorsal = {};
    votos.forEach(v => (porDorsal[v.dorsal] ||= []).push(v.posicion));
    const r = calcularPosicionesFinales(porDorsal);
    const igual = (a, b) => a.puntos === b.puntos && a._hist.every((n, i) => n === b._hist[i]);
    return { orden: r.map(x => Number(x.atleta_id)), sigueEmpatado: r.some((x, i) => i > 0 && igual(x, r[i - 1])) };
}

// filas: competidores de la mesa; votos: todos los de sus categorías; jueces: los del panel activo.
// Deben votar el desempate los jueces del panel que juzgaron la ronda empatada.
function estadoDesempates({ fase, filas, votos, jueces }) {
    const grupos = new Map();
    filas.forEach(f => {
        const d = leerDesempate(f.fase_actual);
        if (!d || d.fase !== fase) return;
        if (!grupos.has(f.fase_actual)) grupos.set(f.fase_actual, { codigo: f.fase_actual, lugar: d.lugar, filas: [] });
        grupos.get(f.fase_actual).filas.push(f);
    });

    const categorias = new Set(filas.map(f => f.evento_cat_id));
    const votantes = new Set(votos.filter(v => v.fase_competencia === fase && categorias.has(v.evento_cat_id)).map(v => v.juez_id));
    const enPanel = (jueces || []).map(j => j.id).filter(id => votantes.has(id));
    const esperados = enPanel.length ? enPanel : [...votantes];

    return [...grupos.values()].map(g => {
        const porDorsal = new Map();
        [...g.filas].sort((a, b) => a.numero_atleta - b.numero_atleta).forEach(f => {
            const previo = porDorsal.get(f.numero_atleta);
            if (previo) previo.nombre += ' / ' + (f.atletas?.nombre || '');
            else porDorsal.set(f.numero_atleta, { dorsal: f.numero_atleta, nombre: f.atletas?.nombre || '', atletaId: f.atleta_id, eventoCatId: f.evento_cat_id });
        });
        const atletas = [...porDorsal.values()];
        const propios = votos.filter(v => v.fase_competencia === g.codigo && categorias.has(v.evento_cat_id));

        const porJuez = {};
        propios.forEach(v => {
            const a = atletas.find(x => x.atletaId === v.atleta_id && x.eventoCatId === v.evento_cat_id);
            if (a) (porJuez[v.juez_id] ||= {})[a.dorsal] = v.posicion_asignada;
        });
        const recibidos = esperados.filter(j => atletas.every(a => porJuez[j]?.[a.dorsal]));
        const completo = esperados.length > 0 && recibidos.length === esperados.length;
        const resultado = completo
            ? resolverDesempate(recibidos.flatMap(j => atletas.map(a => ({ dorsal: a.dorsal, posicion: porJuez[j][a.dorsal] }))))
            : { orden: null, sigueEmpatado: false };

        return {
            codigo: g.codigo, lugar: g.lugar, atletas, dorsales: atletas.map(a => a.dorsal),
            esperados, recibidos, completo, porJuez, ...resultado
        };
    });
}

const _dorsales = (filas) => new Set(filas.filter(f => f.numero_atleta != null).map(f => f.numero_atleta));
const _hayMarcados = (filas) => filas.some(f => f.clasificado_fase === false);

// Lo que cada juez puso en una ronda, por número (en parejas los dos reciben el mismo voto).
function _boletas({ fase, filas, votos, jueces }) {
    const dorsalDe = new Map(filas.map(f => [`${f.evento_cat_id}:${f.atleta_id}`, f.numero_atleta]));
    const delPanel = new Set(jueces);
    const porJuez = new Map();
    votos.forEach(v => {
        if (v.fase_competencia !== fase || !delPanel.has(v.juez_id)) return;
        const dorsal = dorsalDe.get(`${v.evento_cat_id}:${v.atleta_id}`);
        if (dorsal == null) return;
        if (!porJuez.has(v.juez_id)) porJuez.set(v.juez_id, new Map());
        porJuez.get(v.juez_id).set(dorsal, v.posicion_asignada);
    });
    return porJuez;
}

function _puntuar(porJuez, jueces, dorsales) {
    const porDorsal = {};
    dorsales.forEach(d => { porDorsal[d] = jueces.map(j => porJuez.get(j)?.get(d)).filter(Boolean); });
    return calcularPosicionesFinales(porDorsal);
}

// Puntos de cada número en una ronda, con la misma regla del cómputo.
function puntosDeRonda({ fase, filas, votos, jueces }) {
    const porJuez = _boletas({ fase, filas, votos, jueces });
    const dorsales = [...new Set([...porJuez.values()].flatMap(m => [...m.keys()]))];
    return Object.fromEntries(_puntuar(porJuez, jueces, dorsales).map(r => [r.atleta_id, r.puntos]));
}

// Cuántos números debe traer cada boleta de la ronda.
function _puestos(fase, filas) {
    const total = _dorsales(filas).size;
    if (fase === 'absoluto') return total;
    const inicial = resolverFaseAutomatica(total);
    if (fase.startsWith('final')) {
        if (_hayMarcados(filas)) return _dorsales(filas.filter(f => f.clasificado_fase !== false)).size;
        return inicial.startsWith('final') ? total : Math.min(total, 6);
    }
    return fase === 'semifinal' && inicial === 'eliminatoria' ? Math.min(total, 15) : total;
}

// Empates en puntos de una ronda terminada. Devuelve null mientras falte la boleta de algún juez del
// panel o alguna tenga puestos repetidos: a medio digitar no se pide nada.
function empatesDeLaRonda({ fase, filas, votos, jueces, puntosPrevios = {} }) {
    const porJuez = _boletas({ fase, filas, votos, jueces });
    const enRonda = [...new Set([...porJuez.values()].flatMap(m => [...m.keys()]))];
    const puestos = _puestos(fase, filas);
    if (!jueces.length || puestos < 2 || enRonda.length !== puestos) return null;
    const completa = jueces.every(j => {
        const m = porJuez.get(j);
        if (!m || !enRonda.every(d => m.has(d))) return false;
        const lugares = [...m.values()].sort((a, b) => a - b);
        return lugares.every((lugar, i) => lugar === i + 1);
    });
    if (!completa) return null;

    const orden = _puntuar(porJuez, jueces, enRonda)
        .map(r => ({ dorsal: Number(r.atleta_id), puntos: r.puntos + (puntosPrevios[r.atleta_id] || 0) }))
        .sort((a, b) => a.puntos - b.puntos);
    const grupos = [];
    for (let i = 0; i < orden.length;) {
        let j = i + 1;
        while (j < orden.length && orden[j].puntos === orden[i].puntos) j++;
        if (j - i > 1) {
            // Antes de una final solo importa el empate que deja a alguien dentro y a alguien fuera;
            // en el absoluto solo se disputa el primer lugar.
            const importa = fase === 'absoluto' ? i === 0 : CORTE[fase] ? i < CORTE[fase] && j > CORTE[fase] : true;
            grupos.push({ lugar: i + 1, dorsales: orden.slice(i, j).map(x => x.dorsal), importa });
        }
        i = j;
    }
    return grupos;
}

// La mesa es una categoría, o los campeones de un absoluto.
async function cargarMesa({ fase, eventoCatId, idEvento, disciplina, modalidad }) {
    if (fase === 'absoluto') {
        let datos = { idEvento, disciplina, modalidad };
        if (!disciplina) {
            const { data, error } = await supabaseAdmin.from('eventos_categorias')
                .select('evento_id, categorias(disciplina, modalidad)').eq('id', eventoCatId).single();
            if (error) throw error;
            datos = { idEvento: data.evento_id, disciplina: data.categorias?.disciplina, modalidad: data.categorias?.modalidad };
        }
        const grupo = await grupoAbsoluto(datos.idEvento, datos.disciplina, datos.modalidad);
        if (!grupo) return null;
        return { idEvento: datos.idEvento, filas: grupo.campeones, catIds: grupo.catIds, oficializado: grupo.campeones.some(c => c.es_ganador_absoluto) };
    }
    const { data, error } = await supabaseAdmin.from('competidores')
        .select('id, id_evento, evento_cat_id, atleta_id, numero_atleta, posicion_final, puntos_totales, clasificado_fase, fase_actual, atletas(nombre)')
        .eq('evento_cat_id', eventoCatId)
        .eq('estatus_pesaje', 'aprobado');
    if (error) throw error;
    if (!data.length) return null;
    return { idEvento: data[0].id_evento, filas: data, catIds: [eventoCatId], oficializado: data.some(c => c.posicion_final != null) };
}

async function _votacion(mesa) {
    const [votos, paneles] = await Promise.all([
        leerTodo(() => supabaseAdmin.from('votaciones_jueces')
            .select('id, evento_cat_id, atleta_id, juez_id, posicion_asignada, panel_id, fase_competencia')
            .in('evento_cat_id', mesa.catIds)),
        panelesDelEvento(mesa.idEvento)
    ]);
    const juecesDe = (fase) => (elegirPanel(paneles, { votos: votos.filter(v => v.fase_competencia === fase) })?.jueces || []);
    return { votos, juecesDe };
}

async function _soltar(mesa, codigo) {
    const marca = await supabaseAdmin.from('competidores').update({ fase_actual: SIN_MARCA })
        .in('evento_cat_id', mesa.catIds).eq('fase_actual', codigo);
    if (marca.error) throw marca.error;
    const votos = await supabaseAdmin.from('votaciones_jueces').delete()
        .in('evento_cat_id', mesa.catIds).eq('fase_competencia', codigo);
    if (votos.error) throw votos.error;
}

async function _marcar(mesa, codigo, dorsales) {
    // Al pedirlo de nuevo los jueces votan desde cero.
    await _soltar(mesa, codigo);
    const ids = mesa.filas.filter(f => dorsales.includes(f.numero_atleta)).map(f => f.id);
    const { error } = await supabaseAdmin.from('competidores').update({ fase_actual: codigo }).in('id', ids);
    if (error) throw error;
}

async function _sincronizar(eventoCatId, fase) {
    const mesa = await cargarMesa({ fase, eventoCatId });
    if (!mesa) return 0;
    const { data: evento, error } = await supabaseAdmin.from('eventos').select('estado, cronograma_mc').eq('id', mesa.idEvento).single();
    if (error) throw error;
    if (evento.estado !== 'en_progreso') return 0;

    const { votos, juecesDe } = await _votacion(mesa);
    let puntosPrevios = {};
    if (fase === 'absoluto') {
        if (mesa.oficializado) return 0;
    } else if (fase === 'final_r2') {
        puntosPrevios = puntosDeRonda({ fase: 'final_r1', filas: mesa.filas, votos, jueces: juecesDe('final_r1').map(j => j.id) });
        // Oficializar la ronda 1 guarda sus puntos; si lo guardado ya es otra cosa, la final está cerrada.
        if (mesa.filas.some(f => f.posicion_final != null && Number(f.puntos_totales) !== (puntosPrevios[f.numero_atleta] || 0))) return 0;
        for (const codigo of new Set(mesa.filas.map(f => f.fase_actual).filter(c => leerDesempate(c)?.fase === 'final_r1'))) await _soltar(mesa, codigo);
    } else {
        if (mesa.oficializado) return 0;
        if (CORTE[fase] && _hayMarcados(mesa.filas)) return 0;
        // Con ronda 2 en el programa, un empate de la ronda 1 todavía no decide nada.
        const conRonda2 = (evento.cronograma_mc || []).some(b => b.evento_cat_id === eventoCatId && b.fase === 'final' && Number(b.round) === 2);
        if (fase === 'final_r1' && (conRonda2 || votos.some(v => v.fase_competencia === 'final_r2'))) return 0;
    }

    const grupos = empatesDeLaRonda({ fase, filas: mesa.filas, votos, jueces: juecesDe(fase).map(j => j.id), puntosPrevios });
    if (!grupos) return 0;

    const clave = (lugar, dorsales) => `${lugar}:${[...dorsales].sort((a, b) => a - b).join()}`;
    const vigentes = new Set(grupos.map(g => clave(g.lugar, g.dorsales)));
    const pedidos = new Set();
    for (const codigo of new Set(mesa.filas.map(f => f.fase_actual).filter(c => leerDesempate(c)?.fase === fase))) {
        const actual = clave(leerDesempate(codigo).lugar, _dorsales(mesa.filas.filter(f => f.fase_actual === codigo)));
        if (vigentes.has(actual)) pedidos.add(actual);
        else await _soltar(mesa, codigo);
    }
    const nuevos = grupos.filter(g => g.importa && !pedidos.has(clave(g.lugar, g.dorsales)));
    for (const g of nuevos) await _marcar(mesa, codigoDesempate(fase, g.lugar), g.dorsales);
    return nuevos.length;
}

// Dos boletas que llegan a la vez no pueden pedir (y borrar) el mismo desempate.
let cola = Promise.resolve();

// Se llama después de guardar un voto: si la ronda quedó completa y empatada, el desempate sale solo a
// la boleta de los jueces. Devuelve cuántos salieron. Un fallo aquí no puede perder el voto.
function sincronizarDesempates(eventoCatId, fase) {
    if (!RONDAS.includes(fase)) return Promise.resolve(0);
    const turno = cola.then(() => _sincronizar(eventoCatId, fase)).catch(error => {
        console.error('Error pidiendo el desempate automático:', error.message);
        return 0;
    });
    cola = turno;
    return turno;
}

// Motivo por el que una mesa no se puede oficializar ni enviar todavía, o null.
// `posiciones` (número → lugar) o `pasan` (números que siguen) comprueban además que se respete lo que
// ya decidieron los jueces.
async function bloqueoPorDesempate({ posiciones, pasan, ...pedido }) {
    const mesa = await cargarMesa(pedido);
    if (!mesa) return null;
    const { votos, juecesDe } = await _votacion(mesa);
    const desempates = estadoDesempates({ fase: pedido.fase, filas: mesa.filas, votos, jueces: juecesDe(pedido.fase) });
    if (desempates.some(d => !d.completo || d.sigueEmpatado)) {
        return 'Hay un desempate sin resolver: espera las boletas de los jueces o cancélalo en la Mesa de Cómputo.';
    }
    const corte = CORTE[pedido.fase];
    const contradice = desempates.some(d => d.orden.some((dorsal, i) => posiciones?.has(dorsal) && posiciones.get(dorsal) !== d.lugar + i)
        || (pasan && d.lugar <= corte && d.lugar + d.orden.length - 1 > corte && d.orden.some((dorsal, i) => pasan.has(dorsal) !== (d.lugar + i <= corte))));
    return contradice ? 'Los jueces ya decidieron el desempate: recarga la página y vuelve a calcular.' : null;
}

// Se llama al oficializar o al marcar finalistas: la petición ya cumplió su función (los votos quedan).
async function limpiarDesempates(catIds, fases) {
    for (const fase of fases) {
        const { error } = await supabaseAdmin.from('competidores')
            .update({ fase_actual: SIN_MARCA })
            .in('evento_cat_id', catIds)
            .like('fase_actual', `desempate:${fase}:%`);
        if (error) throw error;
    }
}

module.exports = {
    SIN_MARCA, CORTE, codigoDesempate, leerDesempate, resolverDesempate, estadoDesempates, puntosDeRonda,
    empatesDeLaRonda, cargarMesa, sincronizarDesempates, bloqueoPorDesempate, limpiarDesempates
};
