const { supabase, supabaseAdmin } = require('../config/supabase');
const { resultadosPublicados } = require('./inscripcionController');
const QRCode = require('qrcode');
const webpush = require('web-push'); // Import web-push
const { z } = require('zod');
const votingService = require('../services/votingService');
const { datosDeSalida, atletasPorSalida, ordenarPorSalida } = require('../services/ordenSalidaService');
const { lugaresSinFinal, claveLugar } = require('../services/lugaresService');
const XLSX = require('xlsx');
const { invalidarPrefijo } = require('../services/cache');

// Esquema para validar la creación de un evento
const nuevoEventoSchema = z.object({
    NombreEvento: z.string().min(3, "Nombre de evento requerido"),
    Fecha: z.string().refine(val => !isNaN(Date.parse(val)), "Fecha de inicio inválida"),
    Lugar: z.string().min(3, "Lugar requerido"),
    direccion: z.string().optional(),
    fecha_pesaje: z.string().optional(),
    lugar_pesaje: z.string().optional(),
    costo_primera: z.preprocess((val) => parseFloat(val), z.number().min(0)),
    costo_adicional: z.preprocess((val) => parseFloat(val), z.number().min(0)),
    info_pesaje: z.string().optional(),
    Categorias: z.union([z.string(), z.array(z.string())]).optional(),
    fecha_limite_oferta: z.string().optional().refine(val => !val || !isNaN(Date.parse(val)), "Fecha de oferta inválida"),
    costo_oferta_primera: z.preprocess((val) => val === '' ? undefined : parseFloat(val), z.number().min(0).optional()),
    costo_oferta_adicional: z.preprocess((val) => val === '' ? undefined : parseFloat(val), z.number().min(0).optional()),
});

// Configure web-push with VAPID keys from environment variables
if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY && process.env.VAPID_EMAIL) {
    webpush.setVapidDetails(
        `mailto:${process.env.VAPID_EMAIL}`,
        process.env.VAPID_PUBLIC_KEY,
        process.env.VAPID_PRIVATE_KEY
    );
} else {
    console.warn('VAPID keys or email not configured. Push notifications will not work.');
}

// Helper function for uploading to Supabase Storage
async function subirAStorage(file, bucketName, folderName) {
    if (!file) return null;
    const fileName = `${Date.now()}_${file.originalname}`;
    const filePath = `${folderName}/${fileName}`;

    const { error: uploadError } = await supabaseAdmin.storage
        .from(bucketName)
        .upload(filePath, file.buffer, { contentType: file.mimetype });

    if (uploadError) throw uploadError;

    const { data: urlData } = supabaseAdmin.storage.from(bucketName).getPublicUrl(filePath);
    return urlData.publicUrl;
}

const listarEventos = async (req, res) => {
    try {
        const { data: eventosDB, error } = await supabaseAdmin
            .from('eventos')
            .select('id, nombre, estado, fecha_inicio, lugar, url_afiche_evento, costo_primera_cat, costo_adicional, costo_oferta_primera, costo_oferta_adicional, fecha_limite_oferta')
            .order('fecha_inicio', { ascending: false })
            .limit(100);

        if (error) throw error;

        // Un evento fusionado (nombre "{marca1} + {marca2}") se muestra como
        // 2 tarjetas separadas — el usuario pidió poder ver/publicar cada
        // marca de forma independiente aunque compartan una sola fila en BD.
        const eventos = [];
        (eventosDB || []).forEach(ev => {
            const partes = _partesFusionado(ev.nombre);
            if (partes) {
                eventos.push({ ...ev, nombre: partes[0], marca: 'superior' });
                eventos.push({ ...ev, nombre: partes[1], marca: 'principiante' });
            } else {
                eventos.push(ev);
            }
        });

        res.render('eventos/competencias', { eventos });
    } catch (error) {
        res.status(500).send('Error al cargar eventos: ' + error.message);
    }
};

// Oficializar reasigna dorsales y fija el orden de salida: solo antes de que empiece el show.
const ESTADOS_OFICIALIZABLES = ['inscripcion', 'pesaje'];

const prepararEventoPage = async (req, res) => {
    const eventoId = req.params.id;

    try {
        // Paralelizar las queries independientes
        const [
            { data: evento, error: eventoError },
            { data: relaciones, error: errRel }
        ] = await Promise.all([
            supabaseAdmin.from('eventos')
                .select('id, nombre, estado')
                .eq('id', eventoId)
                .single(),

            supabaseAdmin.from('eventos_categorias')
                .select(`id, orden_secuencia_categoria, estatus_logistica,
                    categorias ( id, nombre, modalidad, sexo, disciplina, division )`)
                .eq('evento_id', eventoId)
                .order('orden_secuencia_categoria', { ascending: true })
        ]);

        if (eventoError || !evento) throw eventoError || new Error('Evento no encontrado');
        if (errRel) throw errRel;

        const relIds = (relaciones || []).map(r => r.id);
        
        const { data: allCompetidores, error: errComps } = await supabaseAdmin
            .from('competidores')
            .select(`
                id,
                evento_cat_id,
                atletas!inner (
                    nombre,
                    cedula,
                    gimnasio,
                    peso,
                    estatura
                )
            `)
            .in('evento_cat_id', relIds)
            .eq('id_evento', eventoId)
            .eq('estatus_pesaje', 'aprobado');

        if (errComps) throw errComps;

        const compsByCat = (allCompetidores || []).reduce((acc, c) => {
            if (!acc[c.evento_cat_id]) acc[c.evento_cat_id] = [];
            acc[c.evento_cat_id].push({
                id: c.id,
                nombre: c.atletas?.nombre || 'Sin nombre',
                cedula: c.atletas?.cedula || 'Sin cédula',
                gimnasio: c.atletas?.gimnasio || 'Independiente',
                peso: c.atletas?.peso || '--',
                estatura: c.atletas?.estatura || '--'
            });
            return acc;
        }, {});

        const arrayCategorias = [];

        for (const rel of relaciones || []) {
            const atletasLimpios = compsByCat[rel.id] || [];

            arrayCategorias.push({
                id: rel.id,
                orden_secuencia_categoria: rel.orden_secuencia_categoria,
                estatus_logistica: rel.estatus_logistica,
                categorias: rel.categorias,
                atletas: atletasLimpios,
                total_atletas: atletasLimpios.length
            });
        }

        res.render('eventos/preparacion', {
            eventoId,
            arrayCategorias,
            evento,
            puedeOficializar: ESTADOS_OFICIALIZABLES.includes(evento.estado)
        });
    } catch (error) {
        console.error('Error en preparación de evento:', error.message || error);
        res.status(500).send('Error cargando la preparación del evento.');
    }
};

// En categorias de parejas los dos llevan el mismo dorsal. Manda la pareja elegida al inscribir
// (pareja_atleta_id); a quien no la tenga se le une por orden: primer hombre con primera mujer, etc.
function _gruposDeDorsal(cat, comps) {
    if (!/pairs|parejas/i.test(`${cat.categorias?.disciplina} ${cat.categorias?.nombre}`)) return comps.map(c => [c]);
    const porAtleta = new Map(comps.map(c => [c.atleta_id, c]));
    const enlazados = new Map();
    for (const c of comps) {
        const otro = porAtleta.get(c.pareja_atleta_id);
        if (!otro || otro === c || otro.pareja_atleta_id !== c.atleta_id || enlazados.has(c) || enlazados.has(otro)) continue;
        const grupo = [c, otro];
        enlazados.set(c, grupo).set(otro, grupo);
    }
    const sueltos = comps.filter(c => !enlazados.has(c));
    const hombres = sueltos.filter(c => c.atletas?.sexo === 'M');
    const mujeres = sueltos.filter(c => c.atletas?.sexo === 'F');
    const porOrden = hombres.length + mujeres.length !== sueltos.length
        ? sueltos.reduce((g, c, i) => (i % 2 ? g[g.length - 1].push(c) : g.push([c]), g), [])
        : Array.from({ length: Math.max(hombres.length, mujeres.length) }, (_, i) => [hombres[i], mujeres[i]].filter(Boolean));
    const primero = (g) => Math.min(...g.map(c => comps.indexOf(c)));
    return [...new Set(enlazados.values()), ...porOrden].sort((a, b) => primero(a) - primero(b));
}

const oficializarPreparacion = async (req, res) => {
    const { eventoId, logistica } = req.body;

    if (!eventoId || !Array.isArray(logistica) || logistica.length === 0) {
        return res.status(400).json({ estado: false, mensaje: 'Información logística incompleta.' });
    }

    const todosOrdenes = logistica.map(item => Number(item.orden) || 0);
    const ordenesDuplicados = [...new Set(todosOrdenes.filter((v, i, arr) => arr.indexOf(v) !== i))];
    if (ordenesDuplicados.length > 0) {
        return res.status(400).json({
            estado: false,
            mensaje: `Números de orden duplicados: ${ordenesDuplicados.sort((a, b) => a - b).join(', ')}. Cada categoría debe tener un número de orden único.`
        });
    }

    try {
        const { data: previo, error: errPrevio } = await supabaseAdmin
            .from('eventos').select('estado, cronograma_mc').eq('id', eventoId).single();
        if (errPrevio || !previo) return res.status(404).json({ estado: false, mensaje: 'Evento no encontrado.' });
        if (!ESTADOS_OFICIALIZABLES.includes(previo.estado)) {
            return res.status(409).json({
                estado: false,
                mensaje: `Este evento ya fue oficializado (estado: ${previo.estado}). Volver a oficializar reasignaría los dorsales y desordenaría el programa.`
            });
        }

        // 1. Procesar fusiones y actualizaciones en paralelo
        const promesasLogistica = logistica.map(item => {
            const updates = [
                supabaseAdmin
                .from('eventos_categorias')
                .update({
                    orden_secuencia_categoria: item.orden,
                    estatus_logistica: item.estatus,
                    fusion_destino_id: item.fusion_destino_id || null
                })
                .eq('id', item.evento_cat_id)
            ];

            if (item.estatus === 'fusionada' && item.fusion_destino_id) {
                updates.push(supabaseAdmin.from('competidores')
                    .update({ evento_cat_id: item.fusion_destino_id })
                    .eq('evento_cat_id', item.evento_cat_id)
                    .eq('id_evento', eventoId));
            }
            return updates;
        }).flat();

        await Promise.all(promesasLogistica);

        // 2. Dorsaleo correlativo automático
        const { data: categoriasOrdenadas, error: categoriasError } = await supabaseAdmin
            .from('eventos_categorias')
            .select('id, categorias(nombre, disciplina)')
            .eq('evento_id', eventoId)
            .in('estatus_logistica', ['abierta activa', 'abierta exhibicion', 'exhibicion'])
            .order('orden_secuencia_categoria', { ascending: true });

        if (categoriasError) {
            throw categoriasError;
        }

        if (categoriasOrdenadas && categoriasOrdenadas.length > 0) {
            const catIds = categoriasOrdenadas.map(c => c.id);

            // Una sola query para todos los competidores de todas las categorías
            const { data: todosComps, error: errComps } = await supabaseAdmin
                .from('competidores')
                .select('id, atleta_id, pareja_atleta_id, evento_cat_id, created_at, atletas(sexo)')
                .eq('id_evento', eventoId)
                .eq('estatus_pesaje', 'aprobado')
                .in('evento_cat_id', catIds)
                .order('created_at', { ascending: true });

            if (errComps) throw errComps;

            // Agrupar en memoria respetando orden created_at
            const compsPorCat = {};
            (todosComps || []).forEach(c => {
                if (!compsPorCat[c.evento_cat_id]) compsPorCat[c.evento_cat_id] = [];
                compsPorCat[c.evento_cat_id].push(c);
            });

            // Calcular todos los dorsales en memoria
            const batchUpdates = [];
            let contadorDorsal = 1;
            for (const cat of categoriasOrdenadas) {
                for (const grupo of _gruposDeDorsal(cat, compsPorCat[cat.id] || [])) {
                    grupo.forEach(comp => batchUpdates.push({ id: comp.id, numero_atleta: contadorDorsal }));
                    contadorDorsal++;
                }
            }

            // Una sola llamada upsert para todos los dorsales
            if (batchUpdates.length > 0) {
                const { error: errUpdate } = await supabaseAdmin
                    .from('competidores')
                    .upsert(batchUpdates, { onConflict: 'id' });
                if (errUpdate) throw errUpdate;
            }
        }

        // 3. Cambiar el estado general del evento para habilitar fases en vivo
        await supabaseAdmin
            .from('eventos')
            .update({ estado: 'en_progreso' })
            .eq('id', eventoId);

        // 4. Programa inicial para Backstage y Monitor MC. Las actividades y fases se arman en el editor
        // de Programa General: si ya hay un programa con fases guardado ahí, no se pisa.
        const programaPrevio = Array.isArray(previo.cronograma_mc) ? previo.cronograma_mc : [];
        if (!programaPrevio.some(b => b.fase)) {
            const bloquesCategoria = logistica
                .filter(item => ['abierta activa', 'abierta exhibicion', 'exhibicion'].includes(item.estatus))
                .map(item => ({
                    tipo: 'Categoría',
                    nombre: item.nombre || 'Categoría',
                    orden: Number(item.orden) || 0,
                    evento_cat_id: item.evento_cat_id
                }));
            const actividadesPrevias = programaPrevio.filter(b => b.tipo !== 'Categoría');
            const cronogramaMc = [...bloquesCategoria, ...actividadesPrevias].sort((a, b) => a.orden - b.orden);
            await supabaseAdmin.from('eventos').update({ cronograma_mc: cronogramaMc }).eq('id', eventoId);
        }

        res.json({ estado: true, mensaje: 'Listados reestructurados y dorsales asignados con éxito.' });
    } catch (error) {
        console.error('Error oficializando preparación:', error.message || error);
        res.status(500).json({ estado: false, mensaje: error.message || 'Error al oficializar.' });
    }
};

const verMonitorMC = async (req, res) => {
    const { id } = req.params;
    try {
        const { data: evento, error: errEv } = await supabaseAdmin
            .from('eventos')
            .select('*')
            .eq('id', id)
            .single();

        if (errEv || !evento) return res.redirect('/eventos/competencias');

        // Traer paneles del evento primero, luego sus sillas
        const { data: paneles, error: errPaneles } = await supabaseAdmin
            .from('paneles_jueces')
            .select('id, numero_panel')
            .eq('id_evento', id);

        if (errPaneles) console.error('⚠️ paneles_jueces error (no bloquea):', errPaneles.message);

        let sillasPanel1 = [];
        let setJuecesAlternos = new Set();

        if (paneles && paneles.length > 0) {
            const panelIds = paneles.map(p => p.id);

            const { data: todasLasSillas, error: errSillas } = await supabaseAdmin
                .from('panel_sillas_jueces')
                .select(`
                    numero_silla,
                    panel_id,
                    profiles ( id, nombre )
                `)
                .in('panel_id', panelIds);

            if (errSillas) console.error('⚠️ panel_sillas_jueces error (no bloquea):', errSillas.message);

            const panelMap = Object.fromEntries(paneles.map(p => [p.id, p.numero_panel]));

            sillasPanel1 = (todasLasSillas || [])
                .filter(s => panelMap[s.panel_id] === 1)
                .sort((a, b) => a.numero_silla - b.numero_silla)
                .map(s => ({
                    silla: s.numero_silla,
                    nombre: s.profiles?.nombre || 'Juez no asignado',
                    id: s.profiles?.id
                }));

            const idsPanel1 = new Set(sillasPanel1.map(j => j.id));
            (todasLasSillas || []).forEach(s => {
                if (panelMap[s.panel_id] > 1 && s.profiles && !idsPanel1.has(s.profiles.id)) {
                    setJuecesAlternos.add(s.profiles.nombre);
                }
            });
        }

        const { bloques } = await datosDeSalida(id);

        res.render('eventos/monitor_mc', {
            evento,
            bloques,
            panelPrincipal: sillasPanel1,
            juecesRelevo: Array.from(setJuecesAlternos)
        });
    } catch (error) {
        console.error('❌ EXCEPCIÓN en verMonitorMC:', error.message, error.stack);
        res.redirect('/eventos/competencias');
    }
};

const inyectarJuecesMC = async (req, res) => {
    const { id } = req.params;
    const { panelId } = req.body;
    try {
        const { data: sillasPanel } = await supabaseAdmin
            .from('panel_sillas_jueces')
            .select(`
                numero_silla,
                paneles_jueces ( numero_panel ),
                profiles ( nombre )
            `)
            .eq('panel_id', panelId)
            .order('numero_silla', { ascending: true });

        const listaPanelActivo = (sillasPanel || []).map(s => s.profiles?.nombre || 'Juez Vacío');
        
        const { data: todasLasSillas } = await supabaseAdmin
            .from('panel_sillas_jueces')
            .select('profiles(nombre), paneles_jueces!inner(id_evento)')
            .eq('paneles_jueces.id_evento', id);

        const juecesRelevo = (todasLasSillas || [])
            .map(s => s.profiles?.nombre)
            .filter(n => n && !listaPanelActivo.includes(n));

        const paqueteJuecesMC = {
            tipo_alerta: 'presentacion_jueces',
            timestamp: new Date().toISOString(),
            panel_numero: sillasPanel?.[0]?.paneles_jueces?.numero_panel || 1,
            jueces_mesa: listaPanelActivo,
            jueces_relevo: [...new Set(juecesRelevo)]
        };

        await supabaseAdmin.from('eventos').update({ resultados_en_vivo: paqueteJuecesMC }).eq('id', id);
        res.json({ estado: true, mensaje: "Jueces inyectados." });
    } catch (error) {
        res.status(500).json({ estado: false, mensaje: error.message });
    }
};

// Avanza el índice de la cola de resultados finales (tipo_alerta 'cola_resultados',
// ver estadisticasController.enviarColaResultados) para que el MC anuncie el
// siguiente. Vía supabaseAdmin porque las políticas RLS de eventos solo permiten
// UPDATE a admin/ejecutivo — el rol 'mc' (el que realmente aprieta este botón)
// no pasaría el filtro con el cliente anon.
const avanzarColaResultadosMC = async (req, res) => {
    const { id } = req.params;
    try {
        const { data: evento, error: errEvento } = await supabaseAdmin
            .from('eventos')
            .select('resultados_en_vivo')
            .eq('id', id)
            .single();
        if (errEvento) throw errEvento;

        const actual = evento.resultados_en_vivo || {};
        if (actual.tipo_alerta !== 'cola_resultados') {
            return res.status(400).json({ estado: false, mensaje: 'No hay una cola de resultados activa.' });
        }

        const nuevoIndice = (actual.indice || 0) + 1;
        const { error: errUpdate } = await supabaseAdmin
            .from('eventos')
            .update({ resultados_en_vivo: { ...actual, indice: nuevoIndice } })
            .eq('id', id);
        if (errUpdate) throw errUpdate;

        res.json({ estado: true, indice: nuevoIndice });
    } catch (error) {
        res.status(500).json({ estado: false, mensaje: error.message });
    }
};

const verBoletaJuez = async (req, res) => {
    const { id: eventoId } = req.params;
    const juezId = res.locals.user?.id;
    const { fase: faseParam } = req.query;

    try {
        // Esta función ya está protegida por checkRole(['admin','juez']) a nivel de ruta,
        // así que usa supabaseAdmin (bypassa RLS) en vez del cliente anon: el cliente
        // "supabase" no reenvía el JWT del usuario en llamadas de servidor, por lo que
        // políticas RLS como "auth.uid() = juez_id" en panel_sillas_jueces nunca se
        // cumplían aquí — ningún juez podía encontrar su silla ni acceder a su boleta.
        const { data: evento } = await supabaseAdmin.from('eventos').select('id, nombre, estado').eq('id', eventoId).single();
        if (!evento || evento.estado !== 'en_progreso') return res.send("Acceso Restringido.");

        const { data: asiento } = await supabaseAdmin
            .from('panel_sillas_jueces')
            .select(`numero_silla, panel_id, paneles_jueces!inner(id, numero_panel, id_evento)`)
            .eq('juez_id', juezId)
            .eq('paneles_jueces.id_evento', eventoId)
            .single();

        if (!asiento) return res.render('jueces/espera', { user: res.locals.user });

        const { data: catActiva } = await supabaseAdmin
            .from('eventos_categorias')
            .select(`id, categorias(id, nombre, division)`)
            .eq('evento_id', eventoId)
            .in('estatus_logistica', ['abierta activa', 'abierta exhibicion', 'exhibicion'])
            .order('orden_secuencia_categoria', { ascending: true })
            .limit(1).single();

        if (!catActiva) return res.send("No hay categorías activas.");

        const { data: competidores } = await supabaseAdmin
            .from('competidores')
            .select(`id, numero_atleta, atletas(id, nombre)`)
            .eq('evento_cat_id', catActiva.id)
            .eq('id_evento', eventoId)
            .order('numero_atleta', { ascending: true });

        // Misma fórmula que la Mesa de Cómputo (votingService.resolverFaseAutomatica) para
        // que el voto del juez y la lectura del estadístico caigan en la misma fase.
        const fase = faseParam || votingService.resolverFaseAutomatica((competidores || []).length);

        res.render('eventos/boleta', {
            eventoId,
            catRelId: catActiva.id,
            categoriaNombre: `${catActiva.categorias.nombre}`,
            fase,
            infoPanel: { panel_id: asiento.panel_id, numero_panel: asiento.paneles_jueces.numero_panel, numero_silla: asiento.numero_silla },
            atletas: (competidores || []).map(c => ({ id: c.atletas.id, dorsal: c.numero_atleta || '---', nombre: c.atletas.nombre })),
            user: res.locals.user
        });
    } catch (error) {
        res.status(500).send("Error de conexión.");
    }
};

const verReporteOficial = async (req, res) => {
    const { id: eventoId } = req.params;
    try {
        const { data: evento } = await supabaseAdmin.from('eventos').select('*').eq('id', eventoId).single();
        const { data: relaciones } = await supabaseAdmin
            .from('eventos_categorias')
            .select(`
                id,
                categorias ( nombre, modalidad ),
                competidores ( id, atleta_id, numero_atleta, posicion_final, atletas ( nombre, provincia, gimnasio ) )
            `)
            .eq('evento_id', eventoId)
            .neq('estatus_logistica', 'cerrada')
            .order('orden_secuencia_categoria', { ascending: true });

        const sinFinal = evento.estado === 'finalizado'
            ? await lugaresSinFinal(eventoId, (relaciones || []).flatMap(rel => (rel.competidores || []).map(c => ({ ...c, evento_cat_id: rel.id }))))
            : new Map();

        const reporteData = (relaciones || []).map(rel => {
            let atletas = (rel.competidores || []).map(c => ({ ...c, posicion_final: c.posicion_final || sinFinal.get(claveLugar(rel.id, c.numero_atleta)) || null }));
            atletas.sort((a, b) => (evento.estado === 'finalizado') 
                ? (a.posicion_final || 99) - (b.posicion_final || 99) 
                : (a.numero_atleta || 0) - (b.numero_atleta || 0));

            return { nombreCat: rel.categorias?.nombre, modalidad: rel.categorias?.modalidad, atletas };
        });

        // Cálculo de Ranking de Equipos (Teams)
        const { data: participaciones } = await supabaseAdmin
            .from('competidores')
            .select('posicion_final, es_ganador_absoluto, atletas(preparadores(nombre_completo))')
            .eq('id_evento', eventoId)
            .not('posicion_final', 'is', null);

        const puntosMap = { 1: 7, 2: 5, 3: 4, 4: 3, 5: 2, 6: 1 };
        const teamsRankingRaw = {};

        (participaciones || []).forEach(p => {
            const teamName = p.atletas?.preparadores?.nombre_completo || 'Independientes';
            if (!teamsRankingRaw[teamName]) teamsRankingRaw[teamName] = 0;
            
            if (puntosMap[p.posicion_final]) teamsRankingRaw[teamName] += puntosMap[p.posicion_final];
            if (p.es_ganador_absoluto) teamsRankingRaw[teamName] += 11;
        });

        const rankingTeams = Object.entries(teamsRankingRaw)
            .map(([nombre, puntos]) => ({ nombre, puntos }))
            .sort((a, b) => b.puntos - a.puntos);

        res.render('eventos/reporte_oficial', { evento, reporteData, rankingTeams });
    } catch (error) {
        res.redirect('/eventos');
    }
};

const verDashboardEvento = async (req, res) => {
    const { id } = req.params;
    try {
        // Usamos supabaseAdmin para garantizar que el Dashboard siempre muestre la info oficial sin bloqueos de RLS
        const { data: evento } = await supabaseAdmin
            .from('eventos')
            .select('id, nombre, estado, fecha_inicio, lugar, descripcion, info_pesaje, url_afiche_evento, url_afiche_pesaje, imagenes_galeria, eventos_categorias(id, categorias(id, nombre, modalidad, disciplina, sexo, division))')
            .eq('id', id).single();
        if (!evento) return res.redirect('/eventos');

        let listadoPublico = [];
        if (['en_progreso', 'finalizado'].includes(evento.estado)) {
            const { data: cats } = await supabaseAdmin
                .from('eventos_categorias')
                .select('id, orden_secuencia_categoria, categorias!inner(nombre)')
                .eq('evento_id', id)
                .in('estatus_logistica', ['abierta activa', 'abierta exhibicion', 'exhibicion'])
                .order('orden_secuencia_categoria', { ascending: true });

            if (cats && cats.length > 0) {
                const catIds = cats.map(c => c.id);

                // Una sola query para todos los competidores de todas las categorías activas
                const { data: allComps } = await supabaseAdmin
                    .from('competidores')
                    .select('evento_cat_id, numero_atleta, atletas(nombre, gimnasio)')
                    .in('evento_cat_id', catIds)
                    .order('numero_atleta', { ascending: true });

                const compsByCat = {};
                (allComps || []).forEach(c => {
                    if (!compsByCat[c.evento_cat_id]) compsByCat[c.evento_cat_id] = [];
                    compsByCat[c.evento_cat_id].push(c);
                });

                listadoPublico = cats.map(cat => {
                    const comps = compsByCat[cat.id] || [];
                    return {
                        id:     cat.id,
                        nombre: cat.categorias?.nombre,
                        orden:  cat.orden_secuencia_categoria,
                        total:  comps.length,
                        atletas: comps.map(a => ({
                            dorsal: a.numero_atleta,
                            nombre: a.atletas?.nombre || 'N/A',
                            team:   a.atletas?.gimnasio || 'Independiente'
                        }))
                    };
                });
            }
        }
        const publicados = await resultadosPublicados(id).catch(() => false);
        res.render('eventos/dashboard', { evento, listadoPublico, resultadosPublicados: publicados });
    } catch (error) {
        res.redirect('/eventos');
    }
};

const verDiplomaAtleta = async (req, res) => {
    const { idAtleta, idEvento } = req.params;
    try {
        const { data: comp, error } = await supabase
            .from('competidores')
            .select(`
                posicion_final,
                eventos(nombre, lugar, fecha_inicio),
                eventos_categorias(categorias(nombre)),
                atletas(nombre)
            `)
            .eq('atleta_id', idAtleta)
            .eq('id_evento', idEvento)
            .single();

        if (error || !comp) return res.status(404).send('Certificado no disponible.');

        res.render('eventos/diploma', { comp });
    } catch (error) {
        res.status(500).send('Error al generar diploma.');
    }
};

const verBackstage = async (req, res) => {
    const { id } = req.params;
    try {
        const [{ data: evento, error }, { data: competidores }, { bloques }] = await Promise.all([
            supabaseAdmin.from('eventos').select('*').eq('id', id).single(),
            supabaseAdmin.from('competidores')
                .select(`
                    evento_cat_id,
                    numero_atleta,
                    estatus_pesaje,
                    salida,
                    clasificado_fase,
                    atletas ( nombre, foto_url ),
                    eventos_categorias ( categorias ( nombre ) )
                `)
                .eq('id_evento', id)
                .eq('estatus_pesaje', 'aprobado')
                .order('numero_atleta', { ascending: true }),
            datosDeSalida(id)
        ]);

        if (error) {
            console.error('❌ Supabase error en backstage:', error.message);
            return res.status(500).send(`Error de base de datos: ${error.message}`);
        }
        if (!evento) return res.redirect('/eventos/competencias');

        res.render('eventos/backstage', { evento, bloques, grupos: atletasPorSalida(bloques, competidores || []), competidores: competidores || [] });
    } catch (e) {
        console.error('❌ Excepción en verBackstage:', e.message);
        res.status(500).send(`Error interno: ${e.message}`);
    }
};

const verCentroMando = async (req, res) => {
    const { id } = req.params;
    try {
        const { data: evento, error: errEv } = await supabaseAdmin
            .from('eventos')
            .select('*')
            .eq('id', id)
            .single();

        if (errEv || !evento) return res.redirect('/eventos');

        // Buscamos quién es el presidente asignado en el panel 1 (silla central)
        const { data: presidente } = await supabaseAdmin
            .from('panel_sillas_jueces')
            .select('profiles(nombre), paneles_jueces!inner(id_evento, numero_panel)')
            .eq('paneles_jueces.id_evento', id)
            .eq('paneles_jueces.numero_panel', 1)
            .eq('es_presidente', true)
            .limit(1)
            .single();

        let publicado = null;
        try { publicado = await resultadosPublicados(id); } catch (e) { console.error('Centro de Mando: no se pudo verificar la publicación:', e.message); }

        res.render('eventos/centro_mando', {
            evento,
            presidente: presidente?.profiles?.nombre || 'No asignado',
            resultadosPublicados: publicado
        });
    } catch (error) {
        res.redirect('/eventos');
    }
};

// Cierra la competencia: pasa el evento de 'en_progreso' a 'finalizado'.
// Efecto: entra al Histórico, el atleta ve su resultado/certificado y la boleta digital se cierra.
const cerrarCompetencia = async (req, res) => {
    const { id } = req.params;
    try {
        const { data: evento, error } = await supabaseAdmin
            .from('eventos').select('id, nombre, estado').eq('id', id).single();
        if (error || !evento) return res.status(404).json({ estado: false, mensaje: 'Evento no encontrado.' });
        if (evento.estado === 'finalizado') return res.status(409).json({ estado: false, mensaje: 'La competencia ya estaba cerrada.' });
        if (evento.estado !== 'en_progreso') {
            return res.status(409).json({ estado: false, mensaje: `Solo se puede cerrar una competencia en curso (estado actual: ${evento.estado}).` });
        }

        const { data: actualizado, error: errUpd } = await supabaseAdmin
            .from('eventos').update({ estado: 'finalizado' }).eq('id', id).eq('estado', 'en_progreso').select('id');
        if (errUpd) throw errUpd;
        if (!actualizado || actualizado.length === 0) {
            return res.status(409).json({ estado: false, mensaje: 'El estado del evento cambió mientras se cerraba. Recarga la página.' });
        }

        invalidarPrefijo('/eventos/historico');
        invalidarPrefijo('/eventos/competencias');
        res.json({ estado: true, mensaje: `Competencia cerrada: ${evento.nombre}.` });
    } catch (e) {
        console.error('Error cerrando competencia:', e.message);
        res.status(500).json({ estado: false, mensaje: 'No se pudo cerrar la competencia: ' + e.message });
    }
};

const verCertificadoOficial = async (req, res) => {
    const { idAtleta, idEvento } = req.params;
    try {
        const { data: comp, error } = await supabaseAdmin
            .from('competidores')
            .select(`
                id,
                posicion_final,
                eventos ( id, nombre, lugar, fecha_inicio ),
                eventos_categorias ( categorias ( nombre ) ),
                atletas ( id, nombre )
            `)
            .eq('atleta_id', idAtleta)
            .eq('id_evento', idEvento)
            .single();

        if (error || !comp) return res.status(404).send('Certificado no disponible aún. El evento debe estar oficializado.');

        // Generar QR de validación (URL pública para verificar el logro)
        const validUrl = `${req.protocol}://${req.get('host')}/eventos/validar-logro/${comp.id}`;
        const qrValidacion = await QRCode.toDataURL(validUrl, { margin: 1, color: { dark: '#002d72' } });

        res.render('reportes/certificado', {
            atleta: comp.atletas,
            evento: comp.eventos,
            posicion: comp.posicion_final ? `${comp.posicion_final}° Lugar` : 'Participante',
            categoria: comp.eventos_categorias?.categorias?.nombre || 'N/A',
            qrValidacion
        });
    } catch (error) {
        console.error('🔥 Error al generar certificado:', error.message);
        res.status(500).send('Error interno al procesar el certificado.');
    }
};

const validarLogroPublico = async (req, res) => {
    const { idCompetidor } = req.params;
    try {
        const { data, error } = await supabaseAdmin
            .from('competidores')
            .select(`
                id,
                numero_atleta,
                posicion_final,
                es_ganador_absoluto,
                eventos ( nombre, lugar, fecha_inicio ),
                eventos_categorias ( categorias ( nombre, modalidad, disciplina ) ),
                atletas ( nombre, sexo )
            `)
            .eq('id', idCompetidor)
            .single();

        if (error || !data) throw new Error("Registro de logro no encontrado.");

        res.render('eventos/validar_logro', { 
            logro: data,
            fecha: new Date().toLocaleDateString('es-DO')
        });
    } catch (error) {
        console.error('Error validando logro:', error.message);
        res.status(404).send("<h3>Error de Validación</h3><p>El certificado o logro no pudo ser validado en los registros oficiales de la FDFF.</p>");
    }
};

const verHistorico = async (req, res) => {
    try {
        const { data: eventosPasados, error } = await supabase
            .from('eventos')
            .select('*')
            .eq('estado', 'finalizado')
            .order('fecha_inicio', { ascending: false });

        if (error) throw error;

        const eventos = [];
        (eventosPasados || []).forEach(ev => {
            const partes = _partesFusionado(ev.nombre);
            if (partes) {
                eventos.push({ ...ev, nombre: partes[0], marca: 'superior' });
                eventos.push({ ...ev, nombre: partes[1], marca: 'principiante' });
            } else {
                eventos.push(ev);
            }
        });

        res.render('eventos/historico_lista', { eventos });
    } catch (error) {
        console.error('🔥 Error en histórico:', error.message);
        res.redirect('/eventos/competencias');
    }
};

// Un "evento fusionado" junta 2 marcas (ej. Superior + Principiante) en una
// sola fila de `eventos` — el nombre se arma como "{marca1} + {marca2}" al
// crearlo (ver CLAUDE.md "Eventos fusionados"). Con eso alcanza para saber
// si hay que ofrecer la vista separada por marca, sin una columna nueva.
function _partesFusionado(nombreEvento) {
    if (!nombreEvento || !nombreEvento.includes(' + ')) return null;
    const partes = nombreEvento.split(' + ').map(s => s.trim());
    if (partes.length !== 2) return null;
    return partes;
}

// Centraliza la carga de resultados (evento + categorias + ranking de
// equipo) filtrada por marca — la usan tanto la vista HTML como el export
// a Excel, para no mantener la misma lógica de filtrado en 2 lugares.
async function _datosResultadosPublicos(id, marca) {
    const { data: evento, error: errEv } = await supabaseAdmin.from('eventos').select('*').eq('id', id).single();
    if (errEv || !evento) return null;

    const partesFusion = _partesFusionado(evento.nombre);
    let nombreMostrado = evento.nombre;
    if (partesFusion && marca === 'superior') nombreMostrado = partesFusion[0];
    if (partesFusion && marca === 'principiante') nombreMostrado = partesFusion[1];

    // "Mostrar ciudad en vez de team" es un ajuste puntual pedido solo para
    // este evento (sus 2 marcas) — no es un comportamiento general.
    const mostrarCiudad = id === 'b3395125-7e44-4e73-b7e9-3d4fb11491eb';

    // Logo recortado del afiche oficial (sin fondo) por marca — igual que
    // mostrarCiudad, es exclusivo de este evento, no un campo de `eventos`.
    let logoMarca = null;
    if (id === 'b3395125-7e44-4e73-b7e9-3d4fb11491eb') {
        if (marca === 'superior') logoMarca = '/img/logos-eventos/mr-republica-2026-superior.png';
        if (marca === 'principiante') logoMarca = '/img/logos-eventos/mr-republica-2026-principiante.png';
    }

    const { data: relaciones } = await supabaseAdmin
        .from('eventos_categorias')
        .select(`
            id,
            categorias ( nombre, disciplina, modalidad ),
            competidores ( atleta_id, numero_atleta, posicion_final, es_ganador_absoluto, atletas ( nombre, gimnasio, municipio ) )
        `)
        .eq('evento_id', id)
        .order('orden_secuencia_categoria', { ascending: true });

    // Si el evento es fusionado y se pidió una marca especifica, solo se
    // muestran las categorias de esa marca — "Principiante" en el nombre
    // de la categoria es la marca secundaria, todo lo demas es la principal.
    const relacionesFiltradas = (relaciones || []).filter(rel => {
        if (!partesFusion || !marca) return true;
        const esPrincipiante = /principiante/i.test(rel.categorias?.nombre || '');
        return marca === 'principiante' ? esPrincipiante : !esPrincipiante;
    });

    const evento_cat_ids_marca = new Set(relacionesFiltradas.map(r => r.id));

    const sinFinal = await lugaresSinFinal(id, relacionesFiltradas.flatMap(rel => (rel.competidores || []).map(c => ({ ...c, evento_cat_id: rel.id }))));

    const categorias = relacionesFiltradas
        .map(rel => ({
            nombre_categoria: rel.categorias?.nombre,
            atletas: (rel.competidores || [])
                .map(c => ({ ...c, lugar: c.posicion_final || sinFinal.get(claveLugar(rel.id, c.numero_atleta)) }))
                .filter(c => c.lugar)
                .sort((a, b) => a.lugar - b.lugar)
                .map(a => ({
                    posicion: a.lugar,
                    nombre: a.atletas?.nombre,
                    dorsal: a.numero_atleta,
                    team: mostrarCiudad ? (a.atletas?.municipio || '—') : (a.atletas?.gimnasio || 'Independiente')
                }))
        }))
        // No tiene sentido publicar una categoria sin nadie que la disputara.
        .filter(cat => cat.atletas.length > 0);

    // Absolutos de esta marca: mismo criterio que imprimirResultadosAbsolutos
    // (campeones de categoria agrupados por disciplina+modalidad; solo hay
    // absoluto real si 2+ divisiones distintas produjeron cada una su propio
    // campeón). El ganador del absoluto es quien tenga es_ganador_absoluto.
    const gruposAbsolutos = {};
    relacionesFiltradas.forEach(rel => {
        const cat = rel.categorias || {};
        (rel.competidores || []).forEach(c => {
            if (c.posicion_final !== 1) return;
            const key = `${cat.disciplina || 'Otras'}|||${(cat.modalidad || 'Senior').toLowerCase()}`;
            if (!gruposAbsolutos[key]) gruposAbsolutos[key] = { disciplina: cat.disciplina, modalidad: cat.modalidad, campeones: [] };
            // evento_cat_id identifica la division real — una categoria tipo
            // "Fit Pairs" puede tener 2 co-campeones (los 2 de la pareja) en
            // la MISMA division, y eso no es un absoluto real (hace falta
            // que 2+ divisiones DISTINTAS hayan producido cada una su campeón).
            gruposAbsolutos[key].campeones.push({ nombre: c.atletas?.nombre, esGanador: !!c.es_ganador_absoluto, division: rel.id });
        });
    });
    const absolutos = Object.values(gruposAbsolutos)
        .filter(g => new Set(g.campeones.map(c => c.division)).size >= 2)
        .map(g => ({
            nombre: g.disciplina,
            ganador: g.campeones.find(c => c.esGanador)?.nombre || null
        }));

    // Lógica de Ranking de Equipos (basada en verReporteOficial)
    const { data: participaciones } = await supabaseAdmin
        .from('competidores')
        .select('evento_cat_id, posicion_final, es_ganador_absoluto, atletas(preparadores(nombre_completo))')
        .eq('id_evento', id)
        .not('posicion_final', 'is', null);

    const puntosMap = { 1: 7, 2: 5, 3: 4, 4: 3, 5: 2, 6: 1 };
    const teamsRankingRaw = {};

    (participaciones || [])
        .filter(p => !partesFusion || !marca || evento_cat_ids_marca.has(p.evento_cat_id))
        .forEach(p => {
            const teamName = p.atletas?.preparadores?.nombre_completo || 'Independientes';
            if (!teamsRankingRaw[teamName]) teamsRankingRaw[teamName] = 0;

            if (puntosMap[p.posicion_final]) teamsRankingRaw[teamName] += puntosMap[p.posicion_final];
            if (p.es_ganador_absoluto) teamsRankingRaw[teamName] += 11;
        });

    const rankingTeams = Object.entries(teamsRankingRaw)
        .map(([nombre, puntos]) => ({ nombre, puntos }))
        .sort((a, b) => b.puntos - a.puntos);

    return { evento: { ...evento, nombre: nombreMostrado }, categorias, rankingTeams, absolutos, mostrarCiudad, logoMarca };
}

const verResultadosPublicos = async (req, res) => {
    const { id } = req.params;
    const marca = (req.query.marca || '').toLowerCase(); // 'superior' | 'principiante' | ''
    try {
        const datos = await _datosResultadosPublicos(id, marca);
        if (!datos) return res.redirect('/eventos');

        res.render('eventos/resultados_publicos', { ...datos, marca });
    } catch (error) {
        console.error('🔥 Error en resultados públicos:', error.message);
        res.redirect('/eventos/historico');
    }
};

const exportarResultadosExcel = async (req, res) => {
    const { id } = req.params;
    const marca = (req.query.marca || '').toLowerCase();
    try {
        const datos = await _datosResultadosPublicos(id, marca);
        if (!datos) return res.redirect('/eventos');

        const filas = [];
        const colTeam = datos.mostrarCiudad ? 'Ciudad' : 'Team';
        datos.categorias.forEach(cat => {
            filas.push([cat.nombre_categoria]);
            filas.push(['Pos.', 'Atleta', 'Dorsal', colTeam]);
            cat.atletas.forEach(a => filas.push([a.posicion, a.nombre, a.dorsal, a.team]));
            filas.push([]);
        });

        if (datos.absolutos.length > 0) {
            filas.push(['ABSOLUTOS']);
            datos.absolutos.forEach(ab => filas.push([ab.nombre, ab.ganador || 'Sin definir']));
            filas.push([]);
        }

        const hoja = XLSX.utils.aoa_to_sheet(filas);
        hoja['!cols'] = [{ wch: 8 }, { wch: 32 }, { wch: 10 }, { wch: 28 }];
        const libro = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(libro, hoja, 'Resultados');

        const buffer = XLSX.write(libro, { type: 'buffer', bookType: 'xlsx' });
        const nombreArchivo = `resultados_${datos.evento.nombre}`.replace(/[^a-z0-9]+/gi, '_').toLowerCase() + '.xlsx';

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="${nombreArchivo}"`);
        res.send(buffer);
    } catch (error) {
        console.error('🔥 Error exportando resultados a Excel:', error.message);
        res.redirect(`/eventos/${id}/resultados-publicos${marca ? '?marca=' + marca : ''}`);
    }
};

const crearNuevoEvento = async (req, res) => {
    const {
        NombreEvento, Fecha, Lugar, direccion, fecha_pesaje, lugar_pesaje, direccion_pesaje,
        costo_primera, costo_adicional, info_pesaje, info_boletas, Categorias,
        fecha_limite_oferta, costo_oferta_primera, costo_oferta_adicional
    } = req.body;
    
    try {
        // Validación de entrada
        const validacion = nuevoEventoSchema.safeParse(req.body);
        if (!validacion.success) {
            throw new Error(validacion.error.errors.map(e => e.message).join(". "));
        }

        let bannerEventoUrl = null;
        let bannerPesajeUrl = null;

        // 1. Procesar los Banners si existen
        if (req.files && req.files['banner_evento']) {
            bannerEventoUrl = await subirAStorage(req.files['banner_evento'][0], 'eventos-banners', 'banners');
        }
        if (req.files && req.files['banner_pesaje']) {
            bannerPesajeUrl = await subirAStorage(req.files['banner_pesaje'][0], 'eventos-banners', 'afiches_pesaje');
        }

        // 2. Crear el Evento
        const { data: nuevoEv, error: evError } = await supabaseAdmin
            .from('eventos')
            .insert([{
                nombre: NombreEvento,
                fecha_inicio: Fecha,
                lugar: Lugar,
                direccion,
                fecha_pesaje,
                lugar_pesaje,
                direccion_pesaje,
                costo_primera_cat: parseFloat(costo_primera) || 0,
                costo_adicional: parseFloat(costo_adicional) || 0,
                fecha_limite_oferta: fecha_limite_oferta || null,
                costo_oferta_primera: parseFloat(costo_oferta_primera) || 0,
                costo_oferta_adicional: parseFloat(costo_oferta_adicional) || 0,
                url_afiche_evento: bannerEventoUrl || '', // Sincronizado con el Trigger de la DB
                url_afiche_pesaje: bannerPesajeUrl, // Sincronizado con el Trigger de la DB
                info_pesaje: info_pesaje,
                info_boletas: info_boletas || null,
                estado: 'inscripcion'
            }])
            .select()
            .single();

        if (evError) throw evError;

        // 3. Vincular Categorías (Limpieza de duplicados del body)
        if (Categorias) {
            const ids = Array.isArray(Categorias) ? Categorias : [Categorias];
            const idsUnicos = [...new Set(ids)];

            const vinculos = idsUnicos.map(catId => ({
                evento_id: nuevoEv.id,
                categoria_id: catId,
                orden_secuencia_categoria: 0
            }));

            const { error: errVin } = await supabaseAdmin
                .from('eventos_categorias')
                .insert(vinculos);

            if (errVin) console.error('Error vinculando categorías:', errVin.message);
        }


        // 4. ENVÍO DE NOTIFICACIÓN PUSH
        if (webpush.VAPIDDetails) { // Only send if VAPID is configured
            const payload = JSON.stringify({
                title: '📢 NOTICIA OFICIAL FDFF',
                body: `Nuevo Evento: ${NombreEvento}. ¡Revisa los detalles de pesaje!`,
                image: bannerEventoUrl || '/img/default-event.jpg',
                url: `${req.protocol}://${req.get('host')}/eventos/historico`
            });

            const { data: suscripciones } = await supabaseAdmin.from('notificaciones_suscripciones').select('subscription_json');
            
            if (suscripciones && suscripciones.length > 0) {
                suscripciones.forEach(s => {
                    webpush.sendNotification(JSON.parse(s.subscription_json), payload)
                        .catch(err => console.error("Error enviando push a suscripción:", err.message, s.subscription_json));
                });
            }
        }

        res.redirect(`/eventos/${nuevoEv.id}`);
    } catch (error) {
        console.error('🔥 Error creando evento:', error.message);
        // Need to fetch categories again for rendering the form
        const { data: arrayCategorias, error: catError } = await supabaseAdmin
            .from('categorias')
            .select('*')
            .order('nombre', { ascending: true });

        res.render('nuevoEvento', { 
            error: true, 
            mensaje: 'Fallo al crear el evento: ' + error.message,
            arrayCategorias: arrayCategorias || [],
            evento: null // No event data on error
        });
    }
};

const verEditarEvento = async (req, res) => {
    const { id } = req.params;
    try {
        // 1. Obtener datos del evento
        const { data: evento, error: errEv } = await supabaseAdmin
            .from('eventos')
            .select('*')
            .eq('id', id)
            .single();

        if (errEv || !evento) throw new Error("Evento no encontrado");

        // 2. Obtener todas las categorías disponibles para el listado
        const { data: arrayCategorias } = await supabaseAdmin
            .from('categorias')
            .select('*')
            .order('nombre', { ascending: true });

        // 3. Obtener IDs de categorías ya vinculadas para pre-marcarlas
        const { data: vinculadas } = await supabaseAdmin
            .from('eventos_categorias')
            .select('categoria_id')
            .eq('evento_id', id);

        const categoriasPreseleccionadas = (vinculadas || []).map(v => v.categoria_id);

        res.render('nuevoEvento', { 
            evento, 
            arrayCategorias: arrayCategorias || [], 
            categoriasPreseleccionadas,
            error: false 
        });
    } catch (error) {
        console.error("🔥 Error al cargar edición de evento:", error.message);
        res.redirect('/eventos/competencias');
    }
};

const actualizarEvento = async (req, res) => {
    const { id } = req.params;
    const {
        NombreEvento, Fecha, Lugar, direccion,
        fecha_pesaje, lugar_pesaje, direccion_pesaje,
        info_pesaje, info_boletas, costo_primera, costo_adicional, estado,
        fecha_limite_oferta, costo_oferta_primera, costo_oferta_adicional
    } = req.body;

    try {
        let bannerEventoUrl = null;
        let bannerPesajeUrl = null;

        // 1. Procesar Banners si se adjuntan nuevos
        if (req.files) {
            if (req.files['banner_evento']) {
                bannerEventoUrl = await subirAStorage(req.files['banner_evento'][0], 'eventos-banners', 'banners');
            }
            if (req.files['banner_pesaje']) {
                bannerPesajeUrl = await subirAStorage(req.files['banner_pesaje'][0], 'eventos-banners', 'afiches_pesaje');
            }
        }

        // 2. Preparar objeto de actualización
        const updateData = {
            nombre: NombreEvento,
            fecha_inicio: Fecha,
            lugar: Lugar,
            direccion,
            fecha_pesaje,
            lugar_pesaje,
            direccion_pesaje,
            info_pesaje,
            info_boletas: info_boletas || null,
            costo_primera_cat: parseFloat(costo_primera) || 0,
            costo_adicional: parseFloat(costo_adicional) || 0,
            estado,
            fecha_limite_oferta: fecha_limite_oferta || null,
            costo_oferta_primera: parseFloat(costo_oferta_primera) || 0,
            costo_oferta_adicional: parseFloat(costo_oferta_adicional) || 0,
        };

        if (bannerEventoUrl) updateData.url_afiche_evento = bannerEventoUrl;
        if (bannerPesajeUrl) updateData.url_afiche_pesaje = bannerPesajeUrl;

        const { error } = await supabaseAdmin
            .from('eventos')
            .update(updateData)
            .eq('id', id);

        if (error) throw error;

        // Actualizar categorías vinculadas al evento
        const { Categorias } = req.body;
        if (Categorias !== undefined) {
            const ids = Array.isArray(Categorias) ? Categorias : [Categorias];
            const idsUnicos = [...new Set(ids.filter(Boolean))];

            await supabaseAdmin.from('eventos_categorias').delete().eq('evento_id', id);

            if (idsUnicos.length > 0) {
                const vinculos = idsUnicos.map(catId => ({
                    evento_id: id,
                    categoria_id: catId,
                    orden_secuencia_categoria: 0
                }));
                const { error: errVin } = await supabaseAdmin.from('eventos_categorias').insert(vinculos);
                if (errVin) console.error('Error actualizando categorías:', errVin.message);
            }
        }

        res.redirect(`/eventos/${id}/centro-mando`);
    } catch (error) {
        console.error('🔥 Error actualizando evento:', error.message);
        res.status(500).send('Error al actualizar el evento: ' + error.message);
    }
};

const verAuditoriaRecaudacion = async (req, res) => {
    const { id } = req.params;
    try {
        const { data: evento, error: errEv } = await supabaseAdmin.from('eventos').select('*').eq('id', id).single();
        if (errEv || !evento) return res.redirect('/eventos');

        // Buscamos todos los competidores con sus datos de atleta
        const { data: competidores, error: errComp } = await supabaseAdmin
            .from('competidores')
            .select(`
                id,
                atleta_id,
                created_at,
                atletas!inner (
                    nombre,
                    cedula,
                    estatus_afiliacion,
                    idfdff
                )
            `)
            .eq('id_evento', id);

        if (errComp) throw errComp;

        // Agrupamos por atleta para calcular el cobro (1ra cat + adicionales)
        const desglose = {};
        (competidores || []).forEach(c => {
            const uid = c.atleta_id;
            if (!desglose[uid]) {
                desglose[uid] = {
                    nombre: c.atletas?.nombre || 'N/A',
                    cedula: c.atletas?.cedula || 'N/A',
                    cant: 0,
                    monto: 0,
                    fecha_registro: c.created_at,
                    estatus_afiliacion: c.atletas?.estatus_afiliacion // FIX: Se requiere para el cálculo posterior
                };
            }
            desglose[uid].cant++;
        });

        let totalInscripciones = 0;
        const listaFinal = Object.values(desglose).map(item => {
            // Lógica Early Bird: Comparamos fecha de registro con límite de oferta
            const fechaReg = new Date(item.fecha_registro);
            const fechaLim = evento.fecha_limite_oferta ? new Date(evento.fecha_limite_oferta) : null;
            const esOferta = fechaLim && fechaReg <= fechaLim;

            const p1 = esOferta ? (evento.costo_oferta_primera || evento.costo_primera_cat) : (evento.costo_primera_cat || 0);
            const pA = esOferta ? (evento.costo_oferta_adicional || evento.costo_adicional) : (evento.costo_adicional || 0);

            const costoInscripcion = p1 + ((item.cant - 1) * pA);
            const costoMembresia = (item.estatus_afiliacion === 'pendiente') ? 1500 : 0; // Ejemplo: 1500 membresía
            
            item.monto = costoInscripcion + costoMembresia;
            totalInscripciones += item.monto;
            return item;
        });

        // 2. Traer Ingresos Extras (Patrocinios, Tickets, etc.)
        const { data: extras } = await supabaseAdmin
            .from('evento_ingresos_extra')
            .select('monto')
            .eq('evento_id', id);
        
        const totalExtra = (extras || []).reduce((acc, e) => acc + parseFloat(e.monto || 0), 0);

        // 3. Traer Gastos Operativos
        const { data: gastos } = await supabaseAdmin
            .from('evento_gastos')
            .select('monto')
            .eq('evento_id', id);

        const totalGastos = (gastos || []).reduce((acc, g) => acc + parseFloat(g.monto || 0), 0);

        res.render('eventos/recaudacion', { 
            evento, 
            recaudacion: listaFinal, 
            totalInscripciones,
            totalExtra,
            totalGastos
        });
    } catch (error) {
        console.error("❌ Error en Auditoría de Recaudación:", error.message);
        res.status(500).send("Error en recaudación: " + error.message);
    }
};

const registrarIngresoExtra = async (req, res) => {
    const { evento_id, concepto, monto } = req.body;
    try {
        await supabaseAdmin.from('evento_ingresos_extra').insert([{ evento_id, concepto, monto: parseFloat(monto) }]);
        res.redirect(`/eventos/${evento_id}/recaudacion`);
    } catch (e) { res.status(500).send(e.message); }
};

const registrarGastoOperativo = async (req, res) => {
    const { evento_id, concepto, monto } = req.body;
    try {
        let reciboUrl = null;
        if (req.file) {
            // Utilizamos el helper subirAStorage ya definido en el controlador
            reciboUrl = await subirAStorage(req.file, 'eventos-banners', 'recibos_gastos');
        }

        await supabaseAdmin.from('evento_gastos').insert([{ 
            evento_id, 
            concepto, 
            monto: parseFloat(monto),
            recibo_url: reciboUrl // Asegúrate de tener esta columna en tu tabla de Supabase
        }]);

        res.redirect(`/eventos/${evento_id}/recaudacion`);
    } catch (e) { res.status(500).send(e.message); }
};

const verDJConsola = async (req, res) => {
    const { id } = req.params;
    try {
        const { data: evento, error } = await supabaseAdmin.from('eventos').select('*').eq('id', id).single();
        if (error || !evento) throw new Error("Evento no encontrado para Consola DJ");

        // Traer competidores aprobados con su música
        const { data: competidores } = await supabaseAdmin
            .from('competidores')
            .select(`
                id,
                evento_cat_id,
                numero_atleta,
                musica_url,
                clasificado_fase,
                atletas ( nombre ),
                eventos_categorias (
                    categorias ( nombre )
                )
            `)
            .eq('id_evento', id)
            .eq('estatus_pesaje', 'aprobado')
            .order('numero_atleta', { ascending: true });

        const { bloques } = await datosDeSalida(id);
        res.render('eventos/dj_consola', { evento, grupos: atletasPorSalida(bloques, competidores || []), user: res.locals.user });
    } catch (e) {
        console.error("❌ Error 500 en Consola DJ:", e.message);
        res.status(500).send("Error Interno en Consola DJ: " + e.message);
    }
};

const verGestionFotografia = async (req, res) => {
    const { id } = req.params;
    try {
        const { data: evento, error: errEv } = await supabaseAdmin
            .from('eventos')
            .select('*')
            .eq('id', id)
            .single();

        if (errEv || !evento) throw new Error("Evento no encontrado");

        // Traer competidores aprobados para gestionar sus fotos atléticas
        const { data: competidores, error: errComp } = await supabaseAdmin
            .from('competidores')
            .select(`
                id,
                numero_atleta,
                foto_atletica_url,
                atletas ( nombre )
            `)
            .eq('id_evento', id)
            .eq('estatus_pesaje', 'aprobado')
            .order('numero_atleta', { ascending: true });

        if (errComp) throw errComp;

        res.render('eventos/gestion_fotos', { evento, competidores: competidores || [], user: res.locals.user });
    } catch (error) {
        console.error("❌ Error en verGestionFotografia:", error.message);
        res.status(500).send("Error interno al cargar la gestión de fotos.");
    }
};

const ESCENAS = {
    apertura:    { grad1: '#0d1b4b', grad2: '#1a3a8f' },
    competencia: { grad1: '#3d0000', grad2: '#8b0000' },
    podio:       { grad1: '#4a3500', grad2: '#c8a800' },
    cierre:      { grad1: '#000000', grad2: '#070707' }
};

// Arma lo que sale en pantalla con datos de la base; del navegador solo llega qué se quiere mostrar.
async function _contenidoPantalla(idEvento, { tipo, competidorId, eventoCatId, texto, estilo, escena }) {
    if (tipo === 'limpiar') return { tipo };
    if (tipo === 'mensaje') {
        const mensaje = String(texto || '').trim().slice(0, 200);
        return mensaje ? { tipo, texto: mensaje, estilo: ['info', 'advertencia', 'celebracion', 'neutro'].includes(estilo) ? estilo : 'info' } : null;
    }
    if (tipo === 'escena') return ESCENAS[escena] ? { tipo, nombre: escena, ...ESCENAS[escena] } : null;
    if (tipo === 'atleta_entrada') {
        const { data, error } = await supabaseAdmin.from('competidores')
            .select('atleta_id, numero_atleta, musica_url, atletas(nombre), eventos_categorias(categorias(nombre))')
            .eq('id', competidorId).eq('id_evento', idEvento).maybeSingle();
        if (error) throw error;
        return data && {
            tipo, atleta_id: data.atleta_id, musica_url: data.musica_url || '', dorsal: String(data.numero_atleta ?? ''),
            nombre_atleta: data.atletas?.nombre || '', categoria_nombre: data.eventos_categorias?.categorias?.nombre || 'Categoría'
        };
    }
    if (tipo === 'podio') {
        const { data, error } = await supabaseAdmin.from('competidores')
            .select('numero_atleta, posicion_final, atletas(nombre, provincia, preparador), eventos_categorias(categorias(nombre))')
            .eq('evento_cat_id', eventoCatId).eq('id_evento', idEvento).in('posicion_final', [1, 2, 3])
            .order('posicion_final', { ascending: true });
        if (error) throw error;
        return data.length ? {
            tipo, categoria_nombre: data[0].eventos_categorias?.categorias?.nombre || 'Categoría',
            top3: data.map(c => ({ posicion: c.posicion_final, nombre: c.atletas?.nombre, provincia: c.atletas?.provincia, preparador: c.atletas?.preparador, dorsal: c.numero_atleta }))
        } : null;
    }
    return null;
}

const transmitirPantalla = async (req, res) => {
    try {
        const contenido = await _contenidoPantalla(req.params.id, req.body);
        if (!contenido) return res.status(400).json({ estado: false, mensaje: 'No hay nada que enviar a pantalla.' });
        const { error } = await supabaseAdmin.from('eventos')
            .update({ resultados_en_vivo: { ...contenido, timestamp: Date.now() } })
            .eq('id', req.params.id);
        if (error) throw error;
        res.json({ estado: true });
    } catch (error) {
        console.error('Error enviando a pantalla:', error.message);
        res.status(500).json({ estado: false, mensaje: 'No se pudo enviar a pantalla.' });
    }
};

const verBroadcastLive = async (req, res) => {
    const { id } = req.params;
    try {
        const { data: evento, error } = await supabaseAdmin.from('eventos').select('*').eq('id', id).single();
        if (error || !evento) throw new Error("Evento no encontrado para Broadcast");
        
        // Obtener categorías activas para el panel de video
        const { data: cats } = await supabaseAdmin
            .from('eventos_categorias')
            .select('id, orden_secuencia_categoria, categorias(nombre)')
            .eq('evento_id', id)
            .in('estatus_logistica', ['abierta activa', 'abierta exhibicion', 'exhibicion']);

        res.render('eventos/broadcast_live', { evento, categoriasActivas: ordenarPorSalida(cats || [], evento.cronograma_mc) });
    } catch (e) {
        console.error("❌ Error en Broadcast:", e.message);
        res.status(500).send("Error en Broadcast: " + e.message);
    }
};

const eliminarEvento = async (req, res) => {
    const { id } = req.params;
    try {
        const evCats = await supabaseAdmin.from('eventos_categorias').select('id').eq('evento_id', id);
        const evCatIds = (evCats.data || []).map(ec => ec.id);

        await supabaseAdmin.from('votaciones_jueces').delete().eq('id_evento', id);
        if (evCatIds.length > 0) {
            await supabaseAdmin.from('pre_seleccion_top5').delete().in('evento_cat_id', evCatIds).catch(() => {});
        }
        await supabaseAdmin.from('panel_sillas_jueces').delete().eq('id_evento', id);
        await supabaseAdmin.from('paneles_jueces').delete().eq('id_evento', id);
        await supabaseAdmin.from('competidores').delete().eq('id_evento', id);
        await supabaseAdmin.from('eventos_categorias').delete().eq('evento_id', id);
        const { error } = await supabaseAdmin.from('eventos').delete().eq('id', id);
        if (error) return res.status(500).json({ ok: false, mensaje: error.message });
        res.json({ ok: true });
    } catch (e) {
        res.status(500).json({ ok: false, mensaje: e.message });
    }
};

const verLowerThird = async (req, res) => {
    const { id } = req.params;
    try {
        const { data: evento, error } = await supabaseAdmin.from('eventos').select('id, nombre').eq('id', id).single();
        if (error || !evento) throw new Error('Evento no encontrado');
        res.render('eventos/broadcast/lower_third', { eventoId: id, evento });
    } catch (e) {
        res.status(500).send('Error: ' + e.message);
    }
};

const _construirPrograma = async (eventoId) => {
    const { data: evento, error } = await supabaseAdmin
        .from('eventos')
        .select('id, nombre, lugar, fecha_inicio, cronograma_mc')
        .eq('id', eventoId)
        .single();

    if (error || !evento) return null;

    // Un programa guardado antes de agregar categorías las muestra igual, en el lugar que les toca.
    const bloques = evento.cronograma_mc?.length ? (await datosDeSalida(eventoId)).bloques : [];
    const catIds = bloques.filter(b => b.tipo === 'Categoría' && b.evento_cat_id).map(b => b.evento_cat_id);

    const dorsalesPorCat = {};
    const atletasPorCat = {};
    if (catIds.length > 0) {
        const { data: comps } = await supabaseAdmin
            .from('competidores')
            .select('evento_cat_id, numero_atleta, atletas(nombre, municipio, preparador)')
            .in('evento_cat_id', catIds)
            .order('numero_atleta', { ascending: true });

        (comps || []).forEach(c => {
            if (!dorsalesPorCat[c.evento_cat_id]) dorsalesPorCat[c.evento_cat_id] = [];
            if (!atletasPorCat[c.evento_cat_id]) atletasPorCat[c.evento_cat_id] = [];
            if (c.numero_atleta) dorsalesPorCat[c.evento_cat_id].push(c.numero_atleta);
            atletasPorCat[c.evento_cat_id].push({
                dorsal: c.numero_atleta,
                nombre: c.atletas?.nombre || 'Sin nombre',
                ciudad: c.atletas?.municipio || '—',
                team: c.atletas?.preparador || 'Independiente'
            });
        });
    }

    const programa = bloques.map((b, i) => ({ ...b, orden: i + 1 })).map(b => {
        if (b.tipo !== 'Categoría') return { ...b, totalAtletas: null, dorsalMin: null, dorsalMax: null, atletas: [] };
        const dorsales = dorsalesPorCat[b.evento_cat_id] || [];
        return {
            ...b,
            totalAtletas: dorsales.length,
            dorsalMin: dorsales.length ? Math.min(...dorsales) : null,
            dorsalMax: dorsales.length ? Math.max(...dorsales) : null,
            atletas: atletasPorCat[b.evento_cat_id] || []
        };
    });

    // Roster: jueces del panel principal (silla central = presidente) + invitados manuales
    const { data: panelUno } = await supabaseAdmin
        .from('paneles_jueces')
        .select('id, cantidad_jueces')
        .eq('id_evento', eventoId)
        .eq('numero_panel', 1)
        .maybeSingle();

    let juecesPanel = [];
    if (panelUno) {
        const { data: sillas } = await supabaseAdmin
            .from('panel_sillas_jueces')
            .select('numero_silla, es_presidente, profiles(nombre)')
            .eq('panel_id', panelUno.id)
            .order('numero_silla', { ascending: true });
        juecesPanel = (sillas || [])
            .filter(s => s.profiles)
            .map(s => ({ nombre: s.profiles.nombre, esPresidente: !!s.es_presidente, silla: s.numero_silla }));
    }

    const { data: invitadosDB } = await supabaseAdmin
        .from('programa_invitados')
        .select('categoria, nombre, detalle')
        .eq('evento_id', eventoId)
        .order('orden', { ascending: true });

    return { evento, programa, juecesPanel, invitados: invitadosDB || [] };
};

// Un solo documento: con listado de atletas (Programa Oficial) o sin él con ?atletas=0 (Programa General).
const verProgramaOficial = async (req, res) => {
    try {
        const datos = await _construirPrograma(req.params.id);
        if (!datos) return res.status(404).send('Evento no encontrado.');
        res.render('eventos/programa_oficial', { ...datos, resumido: req.query.atletas === '0' });
    } catch (e) {
        console.error('Error en Programa Oficial:', e.message);
        res.status(500).send('Error: ' + e.message);
    }
};

// Enlace anterior, ya impreso o compartido: lleva al documento único sin atletas.
const verProgramaResumido = (req, res) => {
    res.redirect(`/eventos/${encodeURIComponent(req.params.id)}/programa-oficial?atletas=0`);
};

module.exports = {
    listarEventos,
    prepararEventoPage,
    oficializarPreparacion,
    verMonitorMC,
    inyectarJuecesMC,
    avanzarColaResultadosMC,
    verBoletaJuez,
    verReporteOficial,
    verDashboardEvento,
    verDiplomaAtleta,
    verBackstage,
    verCentroMando,
    cerrarCompetencia,
    verCertificadoOficial,
    validarLogroPublico,
    verHistorico,
    verResultadosPublicos,
    exportarResultadosExcel,
    crearNuevoEvento,
    verEditarEvento,
    actualizarEvento,
    verAuditoriaRecaudacion,
    verDJConsola,
    verGestionFotografia,
    verBroadcastLive,
    transmitirPantalla,
    verLowerThird,
    verProgramaOficial,
    verProgramaResumido,
    registrarIngresoExtra,
    registrarGastoOperativo,
    eliminarEvento
};
