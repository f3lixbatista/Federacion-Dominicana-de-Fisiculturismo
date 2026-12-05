-- «Visto» de cada juez sobre sus calificaciones, para que se recuerde en cualquier equipo.
CREATE TABLE IF NOT EXISTS public.calificaciones_vistas (
    evento_id uuid NOT NULL REFERENCES public.eventos(id) ON DELETE CASCADE,
    juez_id   uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    clave     text NOT NULL,
    vista_en  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (evento_id, juez_id, clave)
);
-- Sin políticas: solo el servidor la lee y la escribe.
ALTER TABLE public.calificaciones_vistas ENABLE ROW LEVEL SECURITY;
