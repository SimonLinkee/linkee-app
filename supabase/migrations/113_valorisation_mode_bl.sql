-- 113 : Valorisation RSE — deux modes par partenaire, plus de valeur par défaut à 8 €/kg.
--  • partners.valuation_mode : 'grille' (grille de produits : prix unitaires × quantités collectées)
--                              ou 'bl' (valeur issue des BL / Cerfa : saisie par le partenaire, le logisticien ou l'admin).
--  • collectes.don_value     : valeur du don d'UNE collecte, saisie ou venue d'un document. Elle prime sur la grille.
--                              Vide = « sans valeur » (compté dans le bilan RSE, jamais estimé).
--  • document_collectes      : un document (BL, justificatif) peut être relié à PLUSIEURS collectes, avec un montant par collecte.
--                              Un trigger recopie la somme des montants dans collectes.don_value.
-- À exécuter dans le SQL Editor de Supabase.

alter table public.partners add column if not exists valuation_mode text not null default 'grille';
alter table public.partners drop constraint if exists partners_valuation_mode_check;
alter table public.partners add constraint partners_valuation_mode_check check (valuation_mode in ('grille', 'bl'));

alter table public.collectes add column if not exists don_value numeric(12,2);
alter table public.collectes drop constraint if exists collectes_don_value_check;
alter table public.collectes add constraint collectes_don_value_check check (don_value is null or don_value >= 0);

create table if not exists public.document_collectes (
  document_id uuid not null references public.documents(id) on delete cascade,
  collecte_id uuid not null references public.collectes(id) on delete cascade,
  amount numeric(12,2) not null default 0 check (amount >= 0),
  created_at timestamptz not null default now(),
  primary key (document_id, collecte_id)
);
create index if not exists document_collectes_collecte on public.document_collectes (collecte_id);
alter table public.document_collectes enable row level security;

drop policy if exists document_collectes_read on public.document_collectes;
create policy document_collectes_read on public.document_collectes for select to authenticated
  using (exists (select 1 from public.collectes c where c.id = document_collectes.collecte_id
                 and (public.field_in_city(c.city_id) or public.admin_in_city(c.city_id) or public.my_role() = 'comptabilite')));
drop policy if exists document_collectes_write on public.document_collectes;
create policy document_collectes_write on public.document_collectes for all to authenticated
  using (exists (select 1 from public.collectes c where c.id = document_collectes.collecte_id
                 and (public.field_in_city(c.city_id) or public.admin_in_city(c.city_id))))
  with check (exists (select 1 from public.collectes c where c.id = document_collectes.collecte_id
                 and (public.field_in_city(c.city_id) or public.admin_in_city(c.city_id))));

-- La valeur d'une collecte = somme des montants que ses documents lui attribuent (vide si plus aucun document).
create or replace function public.trg_document_collectes_sync() returns trigger
  language plpgsql security definer set search_path = public as $$
declare
  cid uuid;
begin
  for cid in
    select x from unnest(array[
      case when tg_op in ('INSERT','UPDATE') then new.collecte_id end,
      case when tg_op in ('UPDATE','DELETE') then old.collecte_id end
    ]) as x where x is not null
  loop
    update public.collectes c
       set don_value = (select sum(amount) from public.document_collectes d where d.collecte_id = cid)
     where c.id = cid;
  end loop;
  return null;
end $$;
drop trigger if exists document_collectes_sync on public.document_collectes;
create trigger document_collectes_sync after insert or update or delete on public.document_collectes
  for each row execute function public.trg_document_collectes_sync();

notify pgrst, 'reload schema';
