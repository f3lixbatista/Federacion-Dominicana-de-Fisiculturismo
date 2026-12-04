// Absoluto: se enfrentan los ganadores de 2 o más categorías de la misma disciplina y modalidad.
// Se cuentan categorías y no personas, porque en parejas los dos de una categoría quedan primeros.
const { supabaseAdmin } = require('../config/supabase');

const claveGrupo = (disciplina, modalidad) => `${disciplina || 'Otras'}|||${(modalidad || 'Senior').toLowerCase()}`;

function agruparAbsolutos(eventosCategorias, competidores) {
    const porCategoria = {};
    competidores.forEach(c => (porCategoria[c.evento_cat_id] ||= []).push(c));

    const grupos = {};
    eventosCategorias.forEach(ec => {
        const filas = porCategoria[ec.id];
        if (!filas) return;
        const cat = ec.categorias || {};
        const grupo = grupos[claveGrupo(cat.disciplina, cat.modalidad)] ||= {
            clave: claveGrupo(cat.disciplina, cat.modalidad),
            disciplina: cat.disciplina || 'Otras',
            modalidad: cat.modalidad || 'Senior',
            catIds: [], campeones: [], pendientes: []
        };
        grupo.catIds.push(ec.id);
        const ganadores = filas.filter(c => c.posicion_final === 1);
        if (!ganadores.length) grupo.pendientes.push(cat.nombre);
        ganadores.forEach(c => grupo.campeones.push({ ...c, eventos_categorias: { id: ec.id, categorias: cat } }));
    });

    return Object.values(grupos)
        .filter(g => g.catIds.length >= 2)
        .map(g => ({
            ...g,
            disputable: new Set(g.campeones.map(c => c.evento_cat_id)).size >= 2,
            campeones: g.campeones.sort((a, b) => (a.numero_atleta || 0) - (b.numero_atleta || 0))
        }));
}

async function gruposDelEvento(idEvento) {
    const [cats, comps] = await Promise.all([
        supabaseAdmin.from('eventos_categorias')
            .select('id, orden_secuencia_categoria, categorias(nombre, disciplina, modalidad, division)')
            .eq('evento_id', idEvento)
            .order('orden_secuencia_categoria', { ascending: true }),
        supabaseAdmin.from('competidores')
            .select('id, evento_cat_id, atleta_id, numero_atleta, posicion_final, es_ganador_absoluto, puntos_totales, fase_actual, atletas(nombre, sexo)')
            .eq('id_evento', idEvento)
            .eq('estatus_pesaje', 'aprobado')
    ]);
    const error = cats.error || comps.error;
    if (error) throw error;
    return agruparAbsolutos(cats.data, comps.data);
}

async function grupoAbsoluto(idEvento, disciplina, modalidad) {
    const clave = claveGrupo(disciplina, modalidad);
    return (await gruposDelEvento(idEvento)).find(g => g.clave === clave && g.disputable) || null;
}

module.exports = { claveGrupo, agruparAbsolutos, gruposDelEvento, grupoAbsoluto };
