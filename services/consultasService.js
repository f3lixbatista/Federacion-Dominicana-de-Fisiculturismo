// PostgREST corta cada respuesta en 1000 filas sin avisar; un evento supera esa cifra en votos.
const PAGINA = 1000;

// `consulta` es una función que arma de nuevo la consulta; debe incluir `id` en el select.
async function leerTodo(consulta) {
    let filas = [];
    for (let desde = 0; ; desde += PAGINA) {
        const { data, error } = await consulta().order('id').range(desde, desde + PAGINA - 1);
        if (error) throw error;
        filas = filas.concat(data || []);
        if (!data || data.length < PAGINA) return filas;
    }
}

module.exports = { leerTodo };
