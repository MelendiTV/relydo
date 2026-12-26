-- Separate operator transaction. Never part of schema deployment.
-- Requires an authorized administrative connection with service_role RPC context.
begin;
set local lock_timeout='3s';
do $close$
declare x record; r public.job_financial_resolutions%rowtype; p public.payments%rowtype;
        before_steps jsonb; ids text[]:='{}'; first_provider uuid;
begin
 if auth.role() is distinct from 'service_role' then raise exception 'SERVICE_ROLE_REQUIRED'; end if;
 for x in select * from (values
   ('7b69ce17-7ff3-40a2-8ba6-e1bb02824dc9'::uuid,'on_the_way',800,9000,700),
   ('5a221ce8-0447-482a-8a5f-bd76db8a6826'::uuid,'arrived',1600,8000,900)
 ) v(job,stage,award,refund,platform) order by job loop
   perform public.co_lock_job(x.job);
   select * into strict r from public.job_financial_resolutions where request_id=x.job for update;
   select * into strict p from public.payments where request_id=x.job for update;
   if r.owner<>'customer_cancel' or r.state not in ('executing','settled')
      or r.decision ? 'cancellation36' or r.compensation_due_at is not null
      or jsonb_array_length(r.plan) is distinct from 2
      or p.status is distinct from 'cancelled' or p.cancellation_stage is distinct from x.stage
      or p.customer_total_amount*100 is distinct from 10500 or lower(p.currency) is distinct from 'usd'
      or p.cancellation_provider_amount*100 is distinct from x.award
      or p.cancellation_platform_amount*100 is distinct from x.platform
      or p.refunded_amount*100 is distinct from x.refund
      or p.released_at is not null or p.stripe_transfer_id is not null
      or p.provider_id is null or (first_provider is not null and first_provider<>p.provider_id)
      or not exists(select 1 from public.service_requests where id=x.job and status='cancelled')
      or public.co_claim_blocks_finance(x.job)
   then raise exception 'UNEXPECTED_CANCELLATION'; end if;
   first_provider:=p.provider_id;
   perform 1 from public.job_financial_steps where request_id=x.job for update;
   select jsonb_agg(to_jsonb(s) order by id) into before_steps from public.job_financial_steps s where request_id=x.job;
   if jsonb_array_length(before_steps) is distinct from 2 or
      (select count(distinct kind) from public.job_financial_steps where request_id=x.job)<>2 or
      (select count(distinct charge_id) from public.job_financial_steps where request_id=x.job)<>1 or
      exists(select 1 from public.job_financial_steps s where s.request_id=x.job and (
        confirmed_at is null or receipt->>'currency' is distinct from 'usd' or
        receipt#>>'{source,paymentId}' is distinct from p.id::text or
        receipt#>>'{source,paymentIntentId}' is distinct from p.provider_payment_id or
        (receipt->>'amount')::numeric is distinct from case kind when 'transfer' then x.award else x.refund end or
        (kind='transfer' and params#>>'{metadata,professional_id}' is distinct from p.provider_id::text)))
   then raise exception 'RECEIPT_MISMATCH'; end if;
   ids:=ids || array(select receipt->>'id' from public.job_financial_steps where request_id=x.job);
   if (public.settle_job_financial_resolution(x.job,'customer_cancel')->>'settled') is distinct from 'true'
    then raise exception 'NOT_SETTLED'; end if;
   if not exists(select 1 from public.job_financial_resolutions where request_id=x.job and state='settled' and plan=r.plan and decision=r.decision)
      or before_steps is distinct from (select jsonb_agg(to_jsonb(s) order by id) from public.job_financial_steps s where request_id=x.job)
      or to_jsonb(p) is distinct from (select to_jsonb(a) from public.payments a where id=p.id)
   then raise exception 'SETTLEMENT_MISMATCH'; end if;
 end loop;
 if (select count(distinct id) from unnest(ids) id)<>4 then raise exception 'DUPLICATE_RECEIPT'; end if;
end $close$;
commit;
