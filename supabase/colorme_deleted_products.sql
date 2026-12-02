alter table public.products add column colorme_deleted_at timestamptz;
comment on column public.products.colorme_deleted_at is 'ColorMe product deletion verified for this catalog identity. Historical row retained.';
alter table public.products add constraint products_deleted_inactive check (colorme_deleted_at is null or is_active is false);

-- A newly observed PID may reuse a SKU. A stale in-flight full sync of the same
-- PID must not undo a later deletion observation.
create function public.colorme_catalog_identity_guard() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  if old.colorme_deleted_at is not null then
    if new.product_id is distinct from old.product_id and new.product_id is not null then
      new.colorme_deleted_at := null;
      new.is_active := true;
    elsif new.colorme_deleted_at is null and (new.full_synced_at is null or new.full_synced_at <= old.colorme_deleted_at) then
      new.colorme_deleted_at := old.colorme_deleted_at;
      new.is_active := false;
    elsif new.colorme_deleted_at is not null then
      new.is_active := false;
    end if;
  end if;
  return new;
end;
$$;
revoke all on function public.colorme_catalog_identity_guard() from public, anon, authenticated;
create trigger colorme_catalog_identity_guard before update of product_id,is_active,colorme_deleted_at
on public.products for each row execute function public.colorme_catalog_identity_guard();

CREATE OR REPLACE FUNCTION public.wms_register_existing_product_barcode(p_workspace text, p_actor uuid, p_request_id uuid, p_command_hash text, p_expected_revision bigint, p_sku text, p_jan text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  v_workspace public.wms_workspaces%rowtype;
  v_member public.wms_members%rowtype;
  v_previous public.wms_operations%rowtype;
  v_now timestamptz := now();
  v_receipt jsonb;
  v_existing text;
  v_payload jsonb;
begin
  if p_workspace is null or p_actor is null or p_request_id is null
    or p_command_hash !~ '^[0-9a-f]{64}$'
    or p_expected_revision is null or p_expected_revision < 0
    or p_sku is null or btrim(p_sku) = ''
    or p_jan is null or (p_jan <> '' and p_jan !~ '^([0-9]{8}|[0-9]{12}|[0-9]{13}|[0-9]{14})$')
  then raise exception 'JAN登録の受付情報が不正です。' using errcode='22023'; end if;

  select * into v_workspace from public.wms_workspaces where id=p_workspace for update;
  if not found then raise exception '共有領域が初期設定されていません。' using errcode='P0002'; end if;

  select * into v_member from public.wms_members
    where workspace_id=p_workspace and user_id=p_actor and active for share;
  if not found or v_member.role <> 'admin' then
    raise exception 'JAN登録には管理者権限が必要です。' using errcode='42501';
  end if;

  select * into v_previous from public.wms_operations
    where workspace_id=p_workspace and request_id=p_request_id;
  if found then
    if v_previous.command_hash <> p_command_hash or v_previous.action <> 'products.register' or v_previous.actor_id <> p_actor then
      raise exception '同じ受付IDに異なる内容または作業者は指定できません。' using errcode='22023';
    end if;
    return v_previous.receipt || jsonb_build_object('replayed', true);
  end if;

  if v_workspace.revision <> p_expected_revision then
    raise exception '共有データが更新されています。最新状態を読み込んで確認してください。' using errcode='40001';
  end if;

  perform 1 from public.products where sku=p_sku and colorme_deleted_at is null for update;
  if not found then raise exception '削除済み、または商品台帳にないSKUにはJANを登録できません。' using errcode='23503'; end if;

  if p_jan <> '' then
    select sku into v_existing from public.products where barcode=p_jan and sku<>p_sku limit 1;
    if found then raise exception 'そのJANは別の商品に登録済みです。' using errcode='23505'; end if;
  end if;

  perform pg_catalog.set_config('wms.jan_manual_sku',p_sku,true);
  update public.products set barcode=nullif(p_jan,''), barcode_authority='manual', updated_at=v_now where sku=p_sku;
  perform pg_catalog.set_config('wms.jan_manual_sku','',true);

  v_payload := v_workspace.payload;
  if jsonb_typeof(v_payload->'productOverrides')='array' then
    v_payload := jsonb_set(
      v_payload,
      '{productOverrides}',
      coalesce((
        select jsonb_agg(
          case when item->>'sku'=p_sku
            then item - 'jan' - 'aliases' - 'barcodeAuthority' - 'blockedBarcodes'
            else item end
          order by ord
        )
        from jsonb_array_elements(v_payload->'productOverrides') with ordinality as x(item,ord)
      ), '[]'::jsonb),
      true
    );
  end if;

  update public.wms_workspaces
    set revision=revision+1, payload=v_payload, updated_at=v_now, updated_by=p_actor
    where id=p_workspace;

  v_receipt := jsonb_build_object('revision',p_expected_revision+1,'requestId',p_request_id,'replayed',false,'committedAt',v_now);
  insert into public.wms_operations(workspace_id,request_id,command_hash,actor_id,action,before_revision,after_revision,receipt,created_at)
  values(p_workspace,p_request_id,p_command_hash,p_actor,'products.register',p_expected_revision,p_expected_revision+1,v_receipt,v_now);

  return v_receipt;
end;
$function$;

CREATE OR REPLACE FUNCTION public.wms_import_product_chunk_v1(p_workspace text, p_actor uuid, p_request_id uuid, p_command_hash text, p_expected_revision bigint, p_products jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  v_workspace public.wms_workspaces%rowtype;
  v_member public.wms_members%rowtype;
  v_previous public.wms_operations%rowtype;
  v_row jsonb;
  v_now timestamptz := now();
  v_receipt jsonb;
  v_sku text;
  v_name text;
  v_verified boolean;
  v_published boolean;
  v_reference_qty integer;
  v_reference_sku text;
  v_authority text;
  v_jan text;
begin
  if p_workspace is null or p_actor is null or p_request_id is null
    or p_command_hash !~ '^[0-9a-f]{64}$'
    or p_expected_revision is null or p_expected_revision < 0
    or jsonb_typeof(p_products) is distinct from 'array'
    or jsonb_array_length(p_products) < 1
    or jsonb_array_length(p_products) > 500
  then
    raise exception '商品CSVの分割保存データが不正です。' using errcode='22023';
  end if;

  select * into v_workspace
  from public.wms_workspaces
  where id=p_workspace
  for update;
  if not found then raise exception '共有領域が初期設定されていません。' using errcode='P0002'; end if;

  select * into v_member
  from public.wms_members
  where workspace_id=p_workspace and user_id=p_actor and active
  for share;
  if not found or v_member.role <> 'admin' then
    raise exception '商品CSV登録には管理者権限が必要です。' using errcode='42501';
  end if;

  select * into v_previous
  from public.wms_operations
  where workspace_id=p_workspace and request_id=p_request_id;
  if found then
    if v_previous.command_hash <> p_command_hash or v_previous.action <> 'products.import' or v_previous.actor_id <> p_actor then
      raise exception '同じ受付IDに異なる内容または作業者は指定できません。' using errcode='22023';
    end if;
    return v_previous.receipt || jsonb_build_object('replayed',true);
  end if;

  if v_workspace.revision <> p_expected_revision then
    raise exception '共有データが更新されています。最新状態を確認してください。' using errcode='40001';
  end if;

  for v_row in select value from jsonb_array_elements(p_products) loop
    if jsonb_typeof(v_row) is distinct from 'object'
      or jsonb_typeof(v_row->'sku') is distinct from 'string'
      or jsonb_typeof(v_row->'name') is distinct from 'string'
    then
      raise exception '商品CSVのSKU・商品名を確認してください。' using errcode='22023';
    end if;

    v_sku := btrim(v_row->>'sku');
    v_name := btrim(v_row->>'name');
    if v_sku !~ '^[A-Z0-9][A-Z0-9._/-]{0,127}$' or length(v_name) not between 1 and 1000 then
      raise exception '商品CSVのSKU・商品名を確認してください。' using errcode='22023';
    end if;

    v_verified := case when v_row ? 'publicationVerified' then (v_row->>'publicationVerified')::boolean else null end;
    v_published := case when v_row ? 'published' then (v_row->>'published')::boolean else null end;
    v_reference_qty := case when v_row ? 'publicationReferenceQty' then (v_row->>'publicationReferenceQty')::integer else null end;
    v_reference_sku := nullif(btrim(v_row->>'publicationReferenceSku'),'');
    v_authority := nullif(btrim(v_row->>'barcodeAuthority'),'');
    v_jan := nullif(btrim(v_row->>'jan'),'');

    if v_reference_qty is not null and v_reference_qty < 0 then
      raise exception '掲載基準在庫数を確認してください。' using errcode='22023';
    end if;
    if v_reference_sku is not null and v_reference_sku !~ '^[A-Z0-9][A-Z0-9._/-]{0,127}$' then
      raise exception '掲載基準SKUを確認してください。' using errcode='22023';
    end if;
    if v_authority is not null and v_authority not in ('csv','manual') then
      raise exception '商品コードの登録元を確認してください。' using errcode='22023';
    end if;
    if v_jan is not null and v_jan !~ '^([0-9]{8}|[0-9]{12}|[0-9]{13}|[0-9]{14})$' then
      raise exception 'JANの形式を確認してください。' using errcode='22023';
    end if;

    insert into public.products(
      sku, product_name, barcode, listing_status, is_listed,
      publication_verified, publication_reference_qty, publication_reference_sku,
      barcode_authority, is_active, updated_at
    ) values (
      v_sku, v_name,
      case when v_authority is not null then v_jan else null end,
      case when v_verified is true then case when v_published is true then '掲載する' else '掲載しない' end else null end,
      coalesce(v_published,true),
      coalesce(v_verified,false), v_reference_qty, coalesce(v_reference_sku,v_sku),
      v_authority, true, v_now
    )
    on conflict(sku) do update set
      product_name=excluded.product_name,
      barcode=case when v_authority is not null then v_jan else public.products.barcode end,
      listing_status=case when v_verified is true then case when v_published is true then '掲載する' else '掲載しない' end else public.products.listing_status end,
      is_listed=case when v_verified is true and v_published is not null then v_published else public.products.is_listed end,
      publication_verified=case when v_verified is not null then v_verified else public.products.publication_verified end,
      publication_reference_qty=coalesce(v_reference_qty,public.products.publication_reference_qty),
      publication_reference_sku=coalesce(v_reference_sku,public.products.publication_reference_sku),
      barcode_authority=coalesce(v_authority,public.products.barcode_authority),
      updated_at=v_now
    where public.products.colorme_deleted_at is null;
  end loop;

  update public.wms_workspaces
  set revision=revision+1, updated_at=v_now, updated_by=p_actor
  where id=p_workspace;

  v_receipt := jsonb_build_object(
    'revision',p_expected_revision+1,
    'requestId',p_request_id,
    'replayed',false,
    'committedAt',v_now
  );

  insert into public.wms_operations(
    workspace_id,request_id,command_hash,actor_id,action,
    before_revision,after_revision,receipt,created_at
  ) values (
    p_workspace,p_request_id,p_command_hash,p_actor,'products.import',
    p_expected_revision,p_expected_revision+1,v_receipt,v_now
  );

  return v_receipt;
end;
$function$;
