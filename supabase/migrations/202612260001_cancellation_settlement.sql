-- P07-02. New decisions only. The plan remains immutable. No historical backfill.
begin;
alter table public.job_financial_resolutions add column compensation_due_at timestamptz;
create index job_compensation_due on public.job_financial_resolutions(compensation_due_at,request_id)
 where owner='customer_cancel' and state in ('reserved','executing') and compensation_due_at is not null;

-- Freeze the original payment projection in the same transaction as cancel_job.
create function public.project_cancelled_compensation() returns trigger
language plpgsql security definer set search_path='' as $$
declare r public.job_financial_resolutions%rowtype; d jsonb; t timestamptz; award numeric;
begin
 select * into r from public.job_financial_resolutions where request_id=new.id and owner='customer_cancel' for update;
 d:=r.decision->'cancellation36';
 if d is null then return new; end if;
 t:=clock_timestamp();
 award:=(d->>'professional')::numeric;
 if r.state not in ('reserved','executing') or r.plan is null or r.compensation_due_at is not null
   or award is null or award<0 or award*100 is distinct from
   (select coalesce(sum((e#>>'{params,amount}')::numeric),0) from jsonb_array_elements(r.plan) e where e->>'kind'='transfer')
   or exists(select 1 from jsonb_array_elements(r.plan) e where e->>'kind'='refund' and not exists(
     select 1 from public.job_financial_steps s where s.request_id=new.id and s.kind='refund'
       and s.charge_id=e->>'chargeId' and s.params=e->'params' and public.financial_receipt_matches(e,s.receipt)))
 then raise exception 'CANCELLATION_PLAN_INCOMPLETE'; end if;
 update public.payments set status='cancelled', refunded_amount=(d->>'refund')::numeric,
   cancellation_stage=d->>'stage', cancellation_penalty_percent=(d->>'percent')::numeric,
   cancellation_penalty_amount=(d->>'penalty')::numeric, cancellation_provider_amount=award,
   cancellation_platform_amount=(d->>'platform')::numeric,cancellation_processed_at=t,updated_at=t
 where id=(d->>'payment')::uuid and request_id=new.id and provider_id=old.preferred_provider_id
   and released_at is null and stripe_transfer_id is null;
 if not found then raise exception 'CANCELLATION_PAYMENT_CONFLICT'; end if;
 if d->>'reassignment' is not null then
   update public.payment_reassignments set status='cancelled',updated_at=t
    where id=(d->>'reassignment')::uuid and request_id=new.id and status in ('available','pending_replacement','applied');
   if not found then raise exception 'CANCELLATION_REASSIGNMENT_CONFLICT'; end if;
 end if;
 update public.job_financial_resolutions set compensation_due_at=case when award>0 then t+interval '36 hours' else t end
 where request_id=new.id;
 return new;
end $$;
revoke all on function public.project_cancelled_compensation() from public,anon,authenticated,service_role;
create trigger project_cancelled_compensation after update of status on public.service_requests
 for each row when (new.status='cancelled' and old.status is distinct from new.status)
 execute function public.project_cancelled_compensation();

create function public.cancellation_ready(p_id uuid) returns boolean
language sql stable security definer set search_path='' as $$
 select exists(
   select 1 from public.job_financial_resolutions r
   join public.service_requests j on j.id=r.request_id
   join public.payments p on p.request_id=j.id and p.id::text=r.decision#>>'{cancellation36,payment}'
   where r.request_id=p_id and r.owner='customer_cancel' and r.state in ('reserved','executing')
     and r.compensation_due_at<=statement_timestamp() and j.status='cancelled' and p.status='cancelled'
     and p.released_at is null and p.stripe_transfer_id is null
     and (p.cancellation_provider_amount=0 or
          r.compensation_due_at=p.cancellation_processed_at+interval '36 hours')
     and p.cancellation_provider_amount=(r.decision#>>'{cancellation36,professional}')::numeric
     and p.refunded_amount=(r.decision#>>'{cancellation36,refund}')::numeric
     and not public.co_claim_blocks_finance(p_id) and not public.co_has_unresolved_payment(p_id)
     and not exists(select 1 from jsonb_array_elements(r.plan) e where e->>'kind'='transfer' and
       (e#>>'{params,metadata,professional_id}' is distinct from p.provider_id::text or
        not exists(select 1 from public.provider_profiles a where a.user_id=p.provider_id and a.stripe_account_id=e->>'destination')))
 )
$$;
revoke all on function public.cancellation_ready(uuid) from public,anon,authenticated,service_role;

create function public.guard_compensation_step() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if exists(select 1 from public.job_financial_resolutions where request_id=new.request_id
   and owner='customer_cancel' and decision ? 'cancellation36') and not public.cancellation_ready(new.request_id)
 then raise exception 'COMPENSATION_NOT_DUE'; end if;
 return new;
end $$;
revoke all on function public.guard_compensation_step() from public,anon,authenticated,service_role;
create trigger guard_compensation_step before insert on public.job_financial_steps
 for each row when (new.kind='transfer') execute function public.guard_compensation_step();

create function public.due_cancelled_compensations(p_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
begin
 if auth.role() is distinct from 'service_role' then raise exception 'SERVICE_ROLE_REQUIRED'; end if;
 if p_id is not null then perform public.co_lock_job(p_id); end if;
 return (select coalesce(jsonb_agg(q),'[]'::jsonb) from (
   select request_id,case when p_id is not null then plan end as instructions
   from public.job_financial_resolutions where owner='customer_cancel' and state in ('reserved','executing')
     and compensation_due_at<=statement_timestamp() and (p_id is null or request_id=p_id)
     and public.cancellation_ready(request_id)
   order by compensation_due_at,request_id limit 25
 ) q);
end $$;
revoke all on function public.due_cancelled_compensations(uuid) from public,anon,authenticated;
grant execute on function public.due_cancelled_compensations(uuid) to service_role;
commit;
