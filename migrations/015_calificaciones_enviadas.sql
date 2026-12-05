-- Categorías cuyas calificaciones el estadístico ya envió a los jueces: { "clave de la mesa": "fecha de envío" }.
ALTER TABLE public.eventos
    ADD COLUMN IF NOT EXISTS calificaciones_enviadas jsonb NOT NULL DEFAULT '{}'::jsonb;
