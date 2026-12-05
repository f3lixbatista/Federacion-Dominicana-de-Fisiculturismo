// Muestra al juez las calificaciones que envía el estadístico; «Visto» queda guardado en su cuenta.
(() => {
    const raiz = document.getElementById('misCalificaciones');
    if (!raiz) return;

    const CLAVE = 'calificaciones:' + raiz.dataset.evento + ':' + raiz.dataset.juez;
    const boton = raiz.querySelector('button');
    let vistas = [];
    let datos = null;
    let capa = null;

    try {
        const recordadas = JSON.parse(localStorage.getItem(CLAVE));
        if (Array.isArray(recordadas)) vistas = recordadas;
    } catch (e) {
        console.warn('Sin memoria local para las calificaciones:', e);
    }
    const guardar = () => {
        try {
            localStorage.setItem(CLAVE, JSON.stringify(vistas));
        } catch (e) {
            console.warn('No se pudo recordar la calificación vista:', e);
        }
    };

    const el = (etiqueta, clase, texto) => {
        const nodo = document.createElement(etiqueta);
        if (clase) nodo.className = clase;
        if (texto != null) nodo.textContent = texto;
        return nodo;
    };

    const tabla = (cabeceras, filas) => {
        const t = el('table', 'table table-sm table-bordered align-middle small mb-3');
        const encabezado = t.createTHead();
        encabezado.className = 'table-light';
        const cabeza = encabezado.insertRow();
        cabeceras.forEach(c => cabeza.appendChild(el('th', 'text-center', c)));
        const cuerpo = t.createTBody();
        filas.forEach(({ clase, celdas }) => {
            const tr = cuerpo.insertRow();
            if (clase) tr.className = clase;
            celdas.forEach(([texto, estilo]) => tr.appendChild(el('td', estilo || 'text-center', texto)));
        });
        return t;
    };

    function cerrar() {
        if (capa) capa.remove();
        capa = null;
    }

    function mostrar(titulo, contenido, textoBoton, alCerrar) {
        cerrar();
        capa = el('div');
        capa.id = 'capaCalificacion';
        capa.style.cssText = 'position:fixed;inset:0;z-index:3000;background:rgba(0,0,0,.85);overflow-y:auto;padding:12px';
        const tarjeta = el('div', 'card mx-auto shadow-lg');
        tarjeta.style.maxWidth = '600px';
        const cuerpo = el('div', 'card-body');
        const visto = el('button', 'btn btn-primary btn-lg w-100 fw-bold py-3', textoBoton);
        visto.type = 'button';
        visto.addEventListener('click', alCerrar);
        cuerpo.append(...contenido, visto);
        tarjeta.append(el('div', 'card-header bg-dark text-white fw-bold', titulo), cuerpo);
        capa.appendChild(tarjeta);
        document.body.appendChild(capa);
    }

    const nota = (valor, pie) => {
        const caja = el('div', 'text-center mb-3');
        caja.append(el('div', 'fw-bold text-primary', valor.toFixed(1)), el('div', 'small text-muted', pie));
        caja.firstChild.style.fontSize = '3rem';
        return caja;
    };

    function contenidoCategoria(c) {
        const partes = [el('h5', 'fw-bold text-center mb-0', c.titulo), nota(c.nota, c.puntos + ' de ' + c.maximo + ' puntos · nota sobre 100 · ' + c.atletas + ' atletas')];
        c.rondas.forEach(r => {
            const clasifica = r.tipo === 'clasificacion';
            partes.push(el('div', 'fw-bold small text-uppercase mb-1', r.etiqueta + ' — ' + r.puntos + ' de ' + r.maximo));
            partes.push(tabla(['#', 'Atleta', 'Tú', 'Panel', 'Pts'], r.filas.map(f => ({
                clase: f.puntos >= 10 ? 'table-success' : f.puntos ? 'table-warning' : 'table-danger',
                celdas: [
                    [String(f.dorsal), 'text-center fw-bold'],
                    [f.nombre + (f.campeon && !clasifica ? ' ★' : ''), 'text-start'],
                    [f.puesto ? f.puesto + '°' : '—'],
                    [f.panel],
                    [String(f.puntos)]
                ]
            }))));
            if (clasifica) partes.push(el('p', 'small text-muted', 'Aquí no importa el orden: puntúa acertar quiénes quedan entre los primeros ' + r.cupo + '.'));
        });
        partes.push(el('p', 'small text-muted', '«Panel» es el resultado calculado sin tu voto. ★ campeón: acertarlo vale doble.'));
        return partes;
    }

    // Primero categoría por categoría y luego los bloques, en cada corte.
    function contenidoResumen(volver) {
        const partes = [];
        datos.cortes.forEach(corte => {
            partes.push(el('h5', 'fw-bold text-center border-bottom pb-2', corte.titulo));
            partes.push(nota(corte.general, 'nota general sobre 100'));
            partes.push(el('div', 'fw-bold small text-uppercase mb-1', 'Por categoría (toca para ver el detalle)'));
            const lista = el('div', 'list-group mb-3');
            datos.categorias.filter(c => corte.claves.includes(c.clave)).forEach(c => {
                const fila = el('button', 'list-group-item list-group-item-action d-flex justify-content-between gap-2 text-start small');
                fila.type = 'button';
                fila.append(el('span', '', c.titulo + ' (' + c.atletas + ')'), el('span', 'fw-bold', c.nota.toFixed(1)));
                fila.addEventListener('click', () => mostrar('Tu calificación', contenidoCategoria(c), 'VOLVER', volver));
                lista.appendChild(fila);
            });
            partes.push(lista);
            partes.push(el('div', 'fw-bold small text-uppercase mb-1', 'Por bloque'));
            partes.push(tabla(['Bloque', 'Nota'], corte.bloques.map(b => ({ celdas: [[b.nombre, 'text-start'], [b.nota.toFixed(1), 'text-center fw-bold']] }))));
        });
        return partes;
    }

    function abrirResumen(titulo, textoBoton, alCerrar) {
        mostrar(titulo, contenidoResumen(() => abrirResumen(titulo, textoBoton, alCerrar)), textoBoton, alCerrar);
    }

    const claveResumen = () => 'resumen:' + datos.categorias.length;

    const marcarVistas = (claves) => {
        vistas = [...new Set([...vistas, ...claves])];
        guardar();
        subir();
    };

    // También sube lo que quedó solo en este equipo porque falló la red.
    async function subir() {
        if (!datos?.vistas) return;
        const vigentes = [claveResumen(), ...datos.categorias.map(c => c.clave)];
        const faltan = vistas.filter(v => vigentes.includes(v) && !datos.vistas.includes(v));
        if (!faltan.length) return;
        try {
            const resp = await fetch(location.pathname + '/calificaciones/visto', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ claves: faltan })
            });
            if (resp.ok && !resp.redirected) datos.vistas.push(...faltan);
        } catch (e) {
            console.error('No se pudo guardar el visto:', e);
        }
    }

    function entregar() {
        if (capa || !datos) return;
        const nuevas = datos.categorias.filter(c => !vistas.includes(c.clave));
        // Con el evento terminado y varias sin ver, van todas juntas en el resumen.
        const resumenFinal = datos.completo && (nuevas.length > 1 || (!nuevas.length && !vistas.includes(claveResumen())));
        if (resumenFinal) {
            return abrirResumen('Terminó el evento: tus calificaciones', 'VISTO', () => {
                marcarVistas([claveResumen(), ...datos.categorias.map(c => c.clave)]);
                cerrar();
            });
        }
        if (!nuevas.length) return;
        const titulo = nuevas.length > 1 ? 'Tu calificación (quedan ' + nuevas.length + ')' : 'Tu calificación';
        mostrar(titulo, contenidoCategoria(nuevas[0]), 'VISTO', () => {
            marcarVistas([nuevas[0].clave]);
            cerrar();
            entregar();
        });
    }

    async function consultar() {
        try {
            const resp = await fetch(location.pathname + '/calificaciones');
            if (!resp.ok || resp.redirected) return;
            datos = await resp.json();
            vistas = [...new Set([...vistas, ...(datos.vistas || [])])];
            guardar();
            subir();
            boton.style.display = datos.categorias.length ? 'block' : 'none';
            boton.textContent = 'Mis calificaciones (' + datos.categorias.length + ')';
            entregar();
        } catch (e) {
            console.error('No se pudo consultar la calificación:', e);
        }
    }

    boton.addEventListener('click', () => { if (datos) abrirResumen('Tus calificaciones del evento', 'CERRAR', cerrar); });
    consultar();
    setInterval(consultar, 12000);
})();
