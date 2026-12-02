// Absoluto: se enfrentan los ganadores de 2 o más categorías de la misma disciplina y modalidad.
// Se cuentan categorías y no personas, porque en parejas los dos de una categoría quedan primeros.
const { supabaseAdmin } = require('../config/supabase');
const { panelesDelEvento, elegirPanel, votosFueraDelPanel } = require('../services/panelesService');
const { normalizarNombre } = require('../services/textoService');
const QRCode = require('qrcode');

const claveGrupo = (disciplina, modalidad) => `${disciplina || 'Otras'}|||${(modalidad || 'Senior').toLowerCase()}`;
const FASE_VOTO = 'absoluto';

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

async function _gruposDelEvento(idEvento) {
    const [cats, comps] = await Promise.all([
        supabaseAdmin.from('eventos_categorias')
            .select('id, orden_secuencia_categoria, categorias(nombre, disciplina, modalidad, division)')
            .eq('evento_id', idEvento)
            .order('orden_secuencia_categoria', { ascending: true }),
        supabaseAdmin.from('competidores')
            .select('id, evento_cat_id, atleta_id, numero_atleta, posicion_final, es_ganador_absoluto, puntos_totales, atletas(nombre, sexo)')
            .eq('id_evento', idEvento)
            .eq('estatus_pesaje', 'aprobado')
    ]);
    const error = cats.error || comps.error;
    if (error) throw error;
    return agruparAbsolutos(cats.data, comps.data);
}

async function _grupo(idEvento, disciplina, modalidad) {
    const clave = claveGrupo(disciplina, modalidad);
    return (await _gruposDelEvento(idEvento)).find(g => g.clave === clave && g.disputable) || null;
}

async function _evento(idEvento) {
    const { data, error } = await supabaseAdmin.from('eventos').select('id, nombre, lugar, fecha_inicio').eq('id', idEvento).single();
    if (error) throw error;
    return data;
}

const verGestionAbsolutos = async (req, res) => {
    const { idEvento } = req.params;
    try {
        res.render('estadisticas/gestion_absolutos', { idEvento, absolutos: await _gruposDelEvento(idEvento) });
    } catch (error) {
        console.error('Error en gestión de absolutos:', error.message);
        res.status(500).send('Error detectando campeones: ' + error.message);
    }
};

const verMesaComputoAbsoluto = async (req, res) => {
    const { evento, disciplina, modalidad } = req.query;
    try {
        const grupo = await _grupo(evento, disciplina, modalidad);
        if (!grupo) return res.status(404).send('Este absoluto todavía no tiene 2 ganadores oficializados.');

        const [paneles, votos] = await Promise.all([
            panelesDelEvento(evento),
            supabaseAdmin.from('votaciones_jueces')
                .select('evento_cat_id, juez_id, atleta_id, posicion_asignada, panel_id')
                .eq('id_evento', evento)
                .eq('fase_competencia', FASE_VOTO)
                .in('evento_cat_id', grupo.catIds)
        ]);
        if (votos.error) throw votos.error;
        const panel = elegirPanel(paneles, { pedido: req.query.panel, votos: votos.data });

        res.render('estadisticas/nueva_mesa_computo', {
            idEvento: evento, grupo, paneles, panelActivo: panel,
            jueces: panel?.jueces || [], votos: votos.data,
            votosFuera: votosFueraDelPanel(panel, votos.data)
        });
    } catch (error) {
        console.error('Error en mesa de absoluto:', error.message);
        res.status(500).send('Error: ' + error.message);
    }
};

const imprimirResultadosAbsolutos = async (req, res) => {
    const { idEvento } = req.params;
    try {
        const [evento, grupos] = await Promise.all([_evento(idEvento), _gruposDelEvento(idEvento)]);
        const absolutos = grupos.filter(g => g.disputable).map(g => ({
            disciplina: g.disciplina,
            modalidad: g.modalidad,
            campeones: g.campeones.map(c => ({
                dorsal: c.numero_atleta,
                nombre: c.atletas?.nombre || 'N/A',
                categoria: c.eventos_categorias.categorias.nombre || 'N/A',
                division: c.eventos_categorias.categorias.division || '--',
                esGanadorAbsoluto: !!c.es_ganador_absoluto,
                puntos: c.puntos_totales || null
            }))
        }));
        res.render('estadisticas/imprimir_absolutos', { evento, absolutos });
    } catch (error) {
        res.status(500).send('Error generando impresión de absolutos: ' + error.message);
    }
};

// Solo marca la inscripción con la que ganó su categoría; los puntos de las categorías no se tocan.
const oficializarAbsoluto = async (req, res) => {
    const { idEvento, disciplina, modalidad, competidorId } = req.body;
    try {
        const grupo = await _grupo(idEvento, disciplina, modalidad);
        const ganador = grupo?.campeones.find(c => c.id === competidorId);
        if (!ganador) return res.status(400).json({ estado: false, mensaje: 'Ese atleta no es uno de los ganadores de este absoluto.' });

        const limpiar = await supabaseAdmin.from('competidores')
            .update({ es_ganador_absoluto: false })
            .eq('id_evento', idEvento)
            .in('evento_cat_id', grupo.catIds);
        if (limpiar.error) throw limpiar.error;
        const marcar = await supabaseAdmin.from('competidores').update({ es_ganador_absoluto: true }).eq('id', ganador.id);
        if (marcar.error) throw marcar.error;

        res.json({ estado: true, mensaje: `Campeón absoluto oficializado: #${ganador.numero_atleta} ${ganador.atletas?.nombre || ''}` });
    } catch (error) {
        console.error('Error oficializando absoluto:', error.message);
        res.status(500).json({ estado: false, mensaje: error.message });
    }
};

// Sin `orden`: llamada a tarima (MC y Backstage). Con `orden` (1.º primero): premiación para el MC.
const enviarAbsolutoMC = async (req, res) => {
    const { idEvento, disciplina, modalidad, orden } = req.body;
    try {
        const grupo = await _grupo(idEvento, disciplina, modalidad);
        if (!grupo) return res.status(400).json({ estado: false, mensaje: 'Absoluto no disponible.' });

        const ficha = c => ({ dorsal: c.numero_atleta, nombre: c.atletas?.nombre });
        const porId = new Map(grupo.campeones.map(c => [c.id, c]));
        const podio = (Array.isArray(orden) ? orden : []).map(id => porId.get(id)).filter(Boolean);
        const cambios = {
            resultados_en_vivo: {
                tipo_alerta: 'clasificados',
                categoria_nombre: `ABSOLUTO: ${grupo.disciplina} (${grupo.modalidad})`,
                fase_competencia: podio.length ? 'Premiación' : 'Llamada a tarima',
                atletas: grupo.campeones.map(ficha),
                atletas_posicion: podio.map((c, i) => ({ ...ficha(c), posicion: i + 1 })).reverse(),
                timestamp: Date.now()
            }
        };
        if (!podio.length) cambios.orden_backstage = { fase: 'ABSOLUTO', atletas: grupo.campeones.map(ficha) };

        const { error } = await supabaseAdmin.from('eventos').update(cambios).eq('id', idEvento);
        if (error) throw error;
        res.json({ estado: true, mensaje: podio.length ? 'Premiación enviada al MC.' : 'Llamada enviada al MC y a Backstage.' });
    } catch (error) {
        console.error('Error enviando absoluto al MC:', error.message);
        res.status(500).json({ estado: false, mensaje: error.message });
    }
};

// Un certificado por cada absoluto con campeón oficializado, con el formato de la impresión masiva
// de certificados. `filtro` ({ disciplina, modalidad }) limita a un solo absoluto.
async function certificadosAbsolutos(req, idEvento, filtro) {
    const [evento, grupos] = await Promise.all([_evento(idEvento), _gruposDelEvento(idEvento)]);
    const clave = filtro?.disciplina ? claveGrupo(filtro.disciplina, filtro.modalidad) : null;
    const campeones = grupos
        .filter(g => g.disputable && (!clave || g.clave === clave))
        .map(g => ({ grupo: g, campeon: g.campeones.find(c => c.es_ganador_absoluto) }))
        .filter(x => x.campeon);

    return Promise.all(campeones.map(async ({ grupo, campeon }) => {
        const validUrl = `${req.protocol}://${req.get('host')}/eventos/validar-logro/${campeon.id}`;
        return {
            id: campeon.id,
            posicion_final: campeon.posicion_final,
            atletas: { nombre: normalizarNombre(campeon.atletas?.nombre) },
            eventos: { nombre: evento.nombre },
            eventos_categorias: { categorias: { nombre: campeon.eventos_categorias.categorias.nombre } },
            absoluto: { mujer: campeon.atletas?.sexo === 'F', disciplina: grupo.disciplina, modalidad: grupo.modalidad },
            qrCode: await QRCode.toDataURL(validUrl, { margin: 1, color: { dark: '#002d72' } })
        };
    }));
}

const imprimirCertificadosAbsolutos = async (req, res) => {
    const { idEvento } = req.params;
    const { disciplina, modalidad } = req.query;
    try {
        const resultados = await certificadosAbsolutos(req, idEvento, disciplina ? { disciplina, modalidad } : null);
        if (!resultados.length) {
            return res.status(409).send('Todavía no hay un campeón absoluto oficializado. Oficialícelo en la Mesa de Cómputo Absoluto y vuelva a imprimir el certificado.');
        }
        res.render('reportes/impresion_masiva', { resultados });
    } catch (error) {
        console.error('Error imprimiendo certificados de absolutos:', error.message);
        res.status(500).send('No se pudieron generar los certificados de los campeones absolutos.');
    }
};

module.exports = {
    agruparAbsolutos,
    claveGrupo,
    certificadosAbsolutos,
    verGestionAbsolutos,
    verMesaComputoAbsoluto,
    imprimirResultadosAbsolutos,
    imprimirCertificadosAbsolutos,
    oficializarAbsoluto,
    enviarAbsolutoMC
};
