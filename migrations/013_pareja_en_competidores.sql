-- Sin llave foránea a atletas a propósito: una segunda relación competidores -> atletas haría
-- ambiguo el `atletas(...)` que usan las consultas de competidores.
alter table public.competidores add column if not exists pareja_atleta_id uuid;
