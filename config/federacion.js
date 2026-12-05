// Lo que cambia según el país donde opera la federación. Al pasar a multi-federación, cada una carga el suyo.
const PAISES = {
    DO: {
        zonaHoraria: 'America/Santo_Domingo',
        edadMayoria: 18,
        presidente: 'Tony Peña R.',
        // En RD la temporada la abre un Mr. Región y la cierra el siguiente; en otros países es año calendario.
        vigenciaMembresia: 'Hasta el próximo Mr. Región',
        // Borrador pendiente de revisión por abogado.
        clausulaMenor: 'Quien firma como padre, madre o tutor legal declara que ejerce la autoridad parental o la tutela del atleta y lo demuestra con documento (acta de nacimiento o decisión que le otorgue la guarda o tutela, junto a su cédula o pasaporte). Autoriza la participación del menor conforme a la Ley 136-03 (Código para el Sistema de Protección y los Derechos Fundamentales de Niños, Niñas y Adolescentes); consiente el tratamiento de los datos personales y el uso de la imagen del menor conforme a la Ley 172-13; acepta en su nombre las condiciones de este documento en la medida en que la ley lo permita; y se obliga a permanecer con el menor durante todo el evento.'
    }
};

const federacion = PAISES[process.env.PAIS_FEDERACION] || PAISES.DO;
// AAAA-MM-DD en la zona de la federación (el servidor corre en UTC).
const hoy = () => new Date().toLocaleDateString('en-CA', { timeZone: federacion.zonaHoraria });

module.exports = { ...federacion, hoy };
