/**
 * Aplica sobre un ranking ya calculado lo que decidieron los jueces en un desempate
 * y señala los empates en puntos que quedan. Lo usan las mesas de cómputo y el servidor al auditar rondas.
 */
const Desempate = {
    // resultados: en orden, con { dorsal, puntos, votosOriginales }.
    // desempates: [{ lugar, dorsales, completo, orden, sigueEmpatado }]
    aplicar: function (resultados, desempates) {
        const lista = resultados.map(r => ({ ...r, dorsal: Number(String(r.dorsal).trim()) }));
        const resueltos = new Set();
        const cambiados = [];
        let pendiente = false;

        (desempates || []).forEach(d => {
            const inicio = lista.findIndex(r => d.dorsales.includes(r.dorsal));
            const grupo = lista.slice(inicio, inicio + d.dorsales.length);
            const puntos = grupo[0]?.puntos;
            const sigueIgual = inicio === d.lugar - 1
                && grupo.length === d.dorsales.length
                && grupo.every(r => d.dorsales.includes(r.dorsal) && r.puntos === puntos)
                && lista[inicio - 1]?.puntos !== puntos
                && lista[inicio + grupo.length]?.puntos !== puntos;
            if (!sigueIgual) { cambiados.push(d); pendiente = true; return; }
            if (!d.completo || d.sigueEmpatado) { pendiente = true; return; }
            lista.splice(inicio, grupo.length, ...d.orden.map(n => grupo.find(r => r.dorsal === n)));
            d.dorsales.forEach(n => resueltos.add(n));
        });

        lista.forEach((r, i) => { r.lugar = i + 1; });
        return { lista, resueltos, cambiados, pendiente };
    },

    // Con `corte` (pasan los N primeros) solo importa el empate que deja a alguien dentro y a alguien fuera.
    empates: function (lista, opciones) {
        const corte = opciones?.corte;
        const resueltos = opciones?.resueltos || new Set();
        const histograma = r => Array.from({ length: 16 }, (_, p) => r.votosOriginales.filter(v => v === p).length).join();
        const grupos = [];
        for (let i = 0; i < lista.length;) {
            let j = i + 1;
            while (j < lista.length && lista[j].puntos === lista[i].puntos) j++;
            const grupo = lista.slice(i, j);
            const importa = !corte || (i < corte && j > corte);
            if (grupo.length > 1 && importa && !grupo.every(r => resueltos.has(r.dorsal))) {
                grupos.push({
                    lugar: i + 1,
                    puntos: grupo[0].puntos,
                    dorsales: grupo.map(r => r.dorsal),
                    total: new Set(grupo.map(histograma)).size < grupo.length
                });
            }
            i = j;
        }
        return grupos;
    },

    texto: function (e) {
        return 'Empate a ' + e.puntos + ' puntos por el ' + e.lugar + '° lugar: ' + e.dorsales.map(d => '#' + d).join(', ') + '. '
            + (e.total ? 'La posición relativa NO los separa.' : 'Por posición relativa quedarían en ese orden.');
    },

    pintar: function (contenedor, empates, aplicado, pedir) {
        contenedor.replaceChildren();
        const aviso = (clase, texto) => {
            const div = document.createElement('div');
            div.className = 'alert ' + clase + ' d-flex flex-wrap justify-content-between align-items-center gap-2 fw-bold';
            const span = document.createElement('span');
            span.textContent = texto;
            div.appendChild(span);
            contenedor.appendChild(div);
            return div;
        };
        aplicado.cambiados.forEach(d => aviso('alert-danger', 'Los votos cambiaron y el desempate del ' + d.lugar + '° lugar ya no corresponde. Cancélalo y vuelve a calcular.'));
        if (aplicado.pendiente) aviso('alert-warning', 'Hay un desempate sin resolver: no se puede enviar ni oficializar hasta recibir todas las boletas, o cancélalo.');
        const pendientes = new Set(aplicado.cambiados.flatMap(d => d.dorsales));
        empates.filter(e => !e.dorsales.some(d => pendientes.has(d))).forEach(e => {
            const div = aviso(e.total ? 'alert-danger' : 'alert-info', this.texto(e));
            if (!pedir) return;
            const boton = document.createElement('button');
            boton.type = 'button';
            boton.className = 'btn btn-dark btn-sm fw-bold';
            boton.textContent = 'PEDIR DESEMPATE A LOS JUECES';
            boton.onclick = () => pedir(e);
            div.appendChild(boton);
        });
    }
};

if (typeof module !== 'undefined') {
    module.exports = Desempate;
}
