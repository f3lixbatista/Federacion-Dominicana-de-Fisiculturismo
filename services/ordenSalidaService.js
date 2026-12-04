// Orden de salida único del show: manda el Programa General (eventos.cronograma_mc); si no hay,
// el orden de categorías del listado oficial de atletas (orden_secuencia_categoria).
const { supabaseAdmin } = require('../config/supabase');
const { leerTodo } = require('./consultasService');

const EN_TARIMA = ['abierta activa', 'abierta exhibicion', 'exhibicion'];
const NIVEL = { eliminatoria: 0, semifinal: 1, final_r1: 2, final_r2: 3 };

const secuencia = (c) => c.orden_secuencia_categoria || 1e9;
const porSecuencia = (a, b) => secuencia(a) - secuencia(b);

// `categorias` viene en orden de listado; cada una que falta en `bloques` entra detrás de la que la precede.
function insertarJunto(bloques, categorias, faltan, crear) {
    const lista = [...bloques];
    faltan.forEach(cat => {
        let destino = -1;
        for (let i = categorias.findIndex(c => c.id === cat.id) - 1; i >= 0 && destino < 0; i--) {
            let j = lista.findIndex(b => b.evento_cat_id === categorias[i].id);
            if (j < 0) continue;
            while (lista[j + 1]?.evento_cat_id === categorias[i].id) j++;
            destino = j + 1;
        }
        if (destino < 0) destino = lista.findIndex(b => b.evento_cat_id);
        if (destino < 0) destino = lista.length;
        lista.splice(destino, 0, ...crear(cat));
    });
    return lista;
}

// categorias: [{ id, orden_secuencia_categoria, nombre }]. Devuelve categorías y actividades en orden de salida.
function bloquesDeSalida(categorias, cronograma) {
    const base = [...categorias].sort(porSecuencia);
    const ids = new Set(base.map(c => c.id));
    const guardados = (cronograma || []).filter(b => !b.evento_cat_id || ids.has(b.evento_cat_id));
    const crear = (c) => [{ tipo: 'Categoría', evento_cat_id: c.id, nombre: c.nombre }];
    if (!guardados.some(b => b.evento_cat_id)) return [...base.flatMap(crear), ...guardados];
    const presentes = new Set(guardados.map(b => b.evento_cat_id));
    return insertarJunto(guardados, base, base.filter(c => !presentes.has(c.id)), crear);
}

// Cada categoría una sola vez, por su primera salida.
function ordenarPorSalida(categorias, cronograma) {
    const porId = new Map(categorias.map(c => [c.id, c]));
    const ids = bloquesDeSalida(categorias, cronograma).map(b => b.evento_cat_id).filter(Boolean);
    return [...new Set(ids)].map(id => porId.get(id));
}

const faseDeBloque = (b) => !b.fase ? null : b.fase !== 'final' ? b.fase : Number(b.round) === 2 ? 'final_r2' : 'final_r1';

// La que está en tarima: el primer bloque sin terminar a partir del último que ya tiene votos.
function categoriaEnTarima(bloques, competidores, votos) {
    const deCategoria = bloques.filter(b => b.evento_cat_id);
    const oficial = new Set(competidores.filter(c => c.posicion_final != null).map(c => c.evento_cat_id));
    const conFinalistas = new Set(competidores.filter(c => c.clasificado_fase === false).map(c => c.evento_cat_id));
    const fases = {};
    votos.forEach(v => (fases[v.evento_cat_id] ||= new Set()).add(v.fase_competencia));

    const votado = (b) => {
        const fase = faseDeBloque(b);
        return !!fases[b.evento_cat_id] && (!fase || fases[b.evento_cat_id].has(fase));
    };
    const terminado = (b) => {
        if (oficial.has(b.evento_cat_id)) return true;
        const fase = faseDeBloque(b);
        if (!fase) return false;
        if (fase === 'semifinal' && conFinalistas.has(b.evento_cat_id)) return true;
        return [...(fases[b.evento_cat_id] || [])].some(f => NIVEL[f] > NIVEL[fase]);
    };

    const ultimo = deCategoria.reduce((u, b, i) => (votado(b) ? i : u), -1);
    const actual = deCategoria.slice(Math.max(ultimo, 0)).find(b => !terminado(b))
        || deCategoria.find(b => !terminado(b))
        || deCategoria[deCategoria.length - 1];
    return actual?.evento_cat_id || null;
}

async function datosDeSalida(idEvento) {
    const [evento, cats, comps] = await Promise.all([
        supabaseAdmin.from('eventos').select('id, cronograma_mc').eq('id', idEvento).single(),
        supabaseAdmin.from('eventos_categorias')
            .select('id, orden_secuencia_categoria, estatus_logistica, categorias(nombre)')
            .eq('evento_id', idEvento),
        leerTodo(() => supabaseAdmin.from('competidores')
            .select('id, evento_cat_id, posicion_final, clasificado_fase')
            .eq('id_evento', idEvento)
            .eq('estatus_pesaje', 'aprobado'))
    ]);
    const error = evento.error || cats.error;
    if (error) throw error;

    const conAtletas = new Set(comps.map(c => c.evento_cat_id));
    const categorias = cats.data
        .filter(c => EN_TARIMA.includes(c.estatus_logistica) && conAtletas.has(c.id))
        .map(c => ({ id: c.id, orden_secuencia_categoria: c.orden_secuencia_categoria, nombre: c.categorias?.nombre || 'Categoría' }));
    const cronograma = evento.data.cronograma_mc || [];

    // Antes del pesaje no hay a quién filtrar: se muestra el programa tal como está guardado.
    const bloques = categorias.length ? bloquesDeSalida(categorias, cronograma) : cronograma;
    return { cronograma, categorias, competidores: comps, bloques };
}

async function categoriaActualDelEvento(idEvento) {
    const [{ bloques, categorias, competidores }, votos] = await Promise.all([
        datosDeSalida(idEvento),
        leerTodo(() => supabaseAdmin.from('votaciones_jueces')
            .select('id, evento_cat_id, fase_competencia')
            .eq('id_evento', idEvento))
    ]);
    return categorias.length ? categoriaEnTarima(bloques, competidores, votos) : null;
}

// Para las listas de atletas (Backstage, DJ): un grupo por salida; la final lleva solo a los finalistas marcados.
function atletasPorSalida(bloques, competidores) {
    const porCategoria = {};
    competidores.forEach(c => (porCategoria[c.evento_cat_id] ||= []).push(c));
    return bloques.filter(b => b.evento_cat_id).map(b => {
        const todos = (porCategoria[b.evento_cat_id] || []).sort((x, y) => (x.numero_atleta || 0) - (y.numero_atleta || 0));
        const soloFinalistas = b.fase === 'final' && todos.some(c => c.clasificado_fase === false);
        return { bloque: b, atletas: soloFinalistas ? todos.filter(c => c.clasificado_fase !== false) : todos };
    }).filter(g => g.atletas.length);
}

module.exports = {
    EN_TARIMA, insertarJunto, bloquesDeSalida, ordenarPorSalida, categoriaEnTarima, atletasPorSalida,
    datosDeSalida, categoriaActualDelEvento
};
