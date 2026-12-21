-- P06-SEC-01: atomic ACL change. No data or global role changes.
DO $p06$
DECLARE
  before_state jsonb;
  current_state jsonb;
  effective jsonb;
  phase integer;
BEGIN
  PERFORM set_config('lock_timeout','3s',true);
  LOCK TABLE ONLY public.payment_reassignments IN SHARE ROW EXCLUSIVE MODE;
  FOR phase IN 1..2 LOOP
    current_state := (select jsonb_build_object(
'payments',(select encode(sha256(convert_to(jsonb_agg(to_jsonb(p) order by id)::text,'UTF8')),'hex') from public.payments p),
'assignments',(select encode(sha256(convert_to(jsonb_agg(to_jsonb(p) order by id)::text,'UTF8')),'hex') from public.payment_reassignments p),
'counts',jsonb_build_array((select count(*) from public.payments),(select count(*) from public.payment_reassignments)),
'rates',(select jsonb_agg(jsonb_build_array(provider_commission_percent,customer_service_fee_percent)) from public.payment_settings where active),
'triggers',(select jsonb_object_agg(tgname,tgenabled) from pg_trigger where tgrelid=c.oid and not tgisinternal),
'functions',(select encode(sha256(convert_to(jsonb_agg(jsonb_build_array(oid,proowner,proacl,prosecdef,prosrc) order by oid)::text,'UTF8')),'hex') from pg_proc where pronamespace='public'::regnamespace and (prosrc ilike '%payment_reassignments%' or proname='referral_reassignment_cash_guard')),
'rls',c.relrowsecurity and not c.relforcerowsecurity and not exists(select from pg_policy where polrelid=c.oid),
'owner',c.relowner::regrole::text) sig from pg_class c where oid='public.payment_reassignments'::regclass);
    effective := (select jsonb_object_agg(rolname, rights) from (
    select r.rolname, string_agg(p, ',' order by ord) filter (
      where has_table_privilege(r.oid,'public.payment_reassignments',p)
    ) rights
    from pg_roles r cross join unnest(array['SELECT','UPDATE','INSERT','DELETE',
      'TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) with ordinality u(p,ord)
    where rolname in ('anon','authenticated','service_role')
    group by r.rolname
  ) m);
    IF current_user <> 'postgres' OR current_state->>'owner' IS DISTINCT FROM 'postgres'
      OR current_state->>'rls' IS DISTINCT FROM 'true'
      OR current_state->'rates' IS DISTINCT FROM '[[10,5]]'::jsonb
      OR current_state->'triggers' IS DISTINCT FROM '{"co_guard_reassignment":"O","referral_reassignment_cash_guard":"O"}'::jsonb
      OR EXISTS (SELECT FROM pg_attribute WHERE attrelid='public.payment_reassignments'::regclass AND attacl IS NOT NULL)
      OR EXISTS (SELECT FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
        WHERE c.oid='public.payment_reassignments'::regclass AND
        (a.grantee NOT IN (c.relowner,'anon'::regrole,'authenticated'::regrole,'service_role'::regrole)
         OR a.is_grantable OR a.grantor<>c.relowner))
      OR EXISTS (SELECT FROM pg_roles r JOIN pg_roles b ON b.oid<>r.oid
        WHERE r.rolname IN ('anon','authenticated','service_role')
        AND (pg_has_role(r.oid,b.oid,'USAGE') OR pg_has_role(r.oid,b.oid,'SET')))
    THEN RAISE EXCEPTION 'P06-SEC-01: unexpected security or financial configuration'; END IF;

    IF phase=1 THEN
      IF effective IS DISTINCT FROM '{"anon":"SELECT,UPDATE,INSERT,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN","authenticated":"SELECT,UPDATE,INSERT,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN","service_role":"SELECT,UPDATE,INSERT,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN"}'::jsonb
      THEN RAISE EXCEPTION 'P06-SEC-01: expected 24 privileges'; END IF;
      before_state := current_state;
      REVOKE ALL PRIVILEGES ON TABLE public.payment_reassignments
        FROM anon, authenticated RESTRICT;
      REVOKE INSERT, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN
        ON TABLE public.payment_reassignments FROM service_role RESTRICT;
    ELSIF effective IS DISTINCT FROM '{"anon":null,"authenticated":null,"service_role":"SELECT,UPDATE"}'::jsonb
      OR before_state IS DISTINCT FROM current_state
    THEN RAISE EXCEPTION 'P06-SEC-01: integrity or permissions mismatch'; END IF;
  END LOOP;
END
$p06$;
