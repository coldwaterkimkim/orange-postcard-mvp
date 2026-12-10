-- Internal functions used by the authenticated application dispatcher.
create or replace function postcard.iso_ms(stamp bigint)
returns text language sql immutable strict
set search_path = pg_catalog
as $$
    select to_char(to_timestamp(stamp / 1000.0) at time zone 'UTC',
                   'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
$$;

create or replace function postcard.fulfillment_status(payment text, registered boolean, produced bigint, shipped bigint)
returns text language sql immutable
set search_path = pg_catalog
as $$
    select case when payment <> 'paid' then null
                when not registered then 'awaiting_address'
                when shipped is not null then 'shipped'
                when produced is not null then 'ready_to_ship'
                else 'ready_to_produce' end
$$;

-- Approval and allocation of the shop-wide daily number are one transaction. All
-- callers acquire the approval lock before locking individual orders.
create or replace function postcard.mark_paid(target text)
returns void language plpgsql set search_path = pg_catalog, postcard, pg_temp
as $$
declare
    approved bigint := postcard.now_ms();
    local_day text := to_char(to_timestamp(approved / 1000.0) at time zone 'Asia/Seoul', 'YYYY-MM-DD');
begin
    perform pg_advisory_xact_lock(480116, 1);
    update orders set status = 'paid', dueat = null, paymentupdatedat = approved
        where orderid = target and status <> 'paid';
    if not found then return; end if;

    insert into address_links(orderid, sharetoken) values (target, postcard.new_token(32));
    insert into order_approvals(orderid, approvedat) values (target, approved);
    if not exists (select from postcard_number_cutoff where day >= local_day) then
        insert into postcard_numbers(orderid, day, sequence)
        select target, local_day, coalesce(max(sequence), 0) + 1
        from postcard_numbers where day = local_day;
    end if;
    insert into inbox_messages(orderid, type, createdat)
        values (target, 'paid', postcard.iso_ms(approved)) on conflict (orderid, type) do nothing;
end
$$;

create or replace function postcard.settle_due()
returns void language plpgsql set search_path = pg_catalog, postcard, pg_temp
as $$
declare
    deadline bigint := postcard.now_ms();
    target text;
begin
    if not exists (select from orders where dueat <= deadline) then return; end if;
    perform pg_advisory_xact_lock(480116, 1);
    for target in select orderid from orders where dueat <= deadline order by dueat, orderordinal loop
        perform postcard.mark_paid(target);
    end loop;
end
$$;

create or replace function postcard.create_order(payload jsonb)
returns jsonb language plpgsql set search_path = pg_catalog, postcard, pg_temp
as $$
declare
    row_data orders;
    req text := payload ->> 'requestId';
    note text := payload ->> 'message';
    sender_name text := btrim(coalesce(payload ->> 'senderName', ''));
    sender_phone text := payload ->> 'senderPhone';
    receiver_name text := btrim(payload ->> 'receiverName');
    receiver_phone text := payload ->> 'receiverPhone';
begin
    if jsonb_typeof(payload) is distinct from 'object' or
        payload - array['requestId','message','receiverName','receiverPhone','senderName','senderPhone'] <> '{}' or
        not (payload ?& array['requestId','message','receiverName','receiverPhone','senderPhone']) or
        exists (select from jsonb_each(payload) where jsonb_typeof(value) <> 'string') then
        raise exception '400:요청 항목을 확인해 주세요.';
    end if;
    if req collate "C" !~ '^[A-Za-z0-9_-]{16,128}$' then raise exception '400:주문 요청 번호를 확인해 주세요.'; end if;
    if note !~ '[^[:space:]]' or char_length(note) > 150 or cardinality(string_to_array(note, E'\n')) > 5
        or replace(note, E'\n', '') ~ '[[:cntrl:]]' then raise exception '400:엽서 내용을 확인해 주세요.'; end if;
    if char_length(sender_name) > 80 or char_length(receiver_name) > 80 or
        sender_name collate "C" !~ '^[가-힣ㄱ-ㅎㅏ-ㅣA-Za-z ]*$' or
        receiver_name collate "C" !~ '^[가-힣ㄱ-ㅎㅏ-ㅣA-Za-z ]+$' then raise exception '400:이름을 확인해 주세요.'; end if;
    if sender_phone !~ '^010[0-9]{8}$' or char_length(receiver_phone) > 11 or
        receiver_phone !~ '^((010|070)[0-9]{8}|(02|03[1-3]|04[1-4]|05[1-5]|06[1-4])[0-9]{7,8})$' then
        raise exception '400:연락처를 확인해 주세요.';
    end if;

    if sender_name <> '' then
        insert into orders(orderid, ownertoken, requestid, message, sendername, senderphone, receivername,
                           receiverphone, amount, status, createdat)
        values (gen_random_uuid()::text, postcard.new_token(32), req, note, sender_name, sender_phone,
                receiver_name, receiver_phone, 3900, 'pending', postcard.now_ms())
        on conflict (requestid) do nothing;
    end if;
    select * into row_data from orders where requestid = req;
    if not found then raise exception '400:보내는 분 이름을 입력해 주세요.'; end if;
    if (row_data.message, row_data.sendername, row_data.senderphone, row_data.receivername, row_data.receiverphone)
        is distinct from (note, sender_name, sender_phone, receiver_name, receiver_phone) then
        raise exception '409:이미 다른 내용으로 사용한 주문 요청 번호예요.';
    end if;
    return jsonb_build_object('orderId',row_data.orderid,'ownerToken',row_data.ownertoken,
        'status',row_data.status,'amount',row_data.amount,'checkoutUrl',
        (case when row_data.status = 'paid' then '/complete/#' else '/pay/#' end) || row_data.ownertoken);
end
$$;

create or replace function postcard.owner_order(row_data postcard.orders)
returns jsonb language plpgsql stable set search_path = pg_catalog, postcard, pg_temp
as $$
declare
    info jsonb := jsonb_build_object('orderId', row_data.orderid, 'amount', row_data.amount, 'status', row_data.status);
    details jsonb;
begin
    if row_data.status <> 'paid' then
        return info || jsonb_build_object('addressRegistered', false, 'fulfillmentStatus', null);
    end if;
    select jsonb_build_object('receiverName',row_data.receivername,'shareToken',l.sharetoken,
        'addressRegistered',a.orderid is not null,'fulfillmentStatus',
        postcard.fulfillment_status(row_data.status,a.orderid is not null,a.producedat,a.shippedat))
        || case when l.recipientlinkcopied = 1 then '{"recipientLinkCopied":true}'::jsonb else '{}'::jsonb end
        || case when g.orderid is null then '{}'::jsonb else
            jsonb_build_object('giftMessage',jsonb_build_object('title',g.title,'description',g.description)) end
        || case when n.orderid is null then '{}'::jsonb else
            jsonb_build_object('postcardNumber',jsonb_build_object('day',n.day,'sequence',n.sequence)) end
    into strict details from address_links l left join addresses a using (orderid)
        left join gift_messages g using (orderid) left join postcard_numbers n using (orderid)
        where l.orderid = row_data.orderid;
    return info || details;
end
$$;

create or replace function postcard.admin_order_request(method text, route text, payload jsonb)
returns jsonb language plpgsql set search_path = pg_catalog, postcard, pg_temp
as $$
declare
    target text;
    action text;
    summary jsonb;
    phase text;
    reg addresses;
begin
    if route = '/api/admin/orders' and method = 'GET' then
        target := null;
    elsif route ~ '^/api/admin/orders/[0-9a-f-]{36}(/(produce|ship))?$' then
        target := split_part(route, '/', 5);
        action := nullif(split_part(route, '/', 6), '');
        if not ((action is null and method = 'GET') or (action is not null and method = 'POST')) then
            raise exception '404:요청 경로를 확인해 주세요.';
        end if;
    else raise exception '404:요청 경로를 확인해 주세요.';
    end if;

    if action is not null then
        if payload is distinct from '{}'::jsonb then raise exception '400:요청 항목을 확인해 주세요.'; end if;
        select status into phase from orders where orderid = target for update;
        if not found then raise exception '404:주문을 찾을 수 없어요.'; end if;
        select * into reg from addresses where orderid = target for update;
        if not found or phase <> 'paid' then raise exception '409:결제와 주소 등록이 끝난 주문만 처리할 수 있어요.'; end if;
        if action = 'produce' and reg.producedat is null then
            update addresses set producedat = greatest(postcard.now_ms(), readyat) where orderid = target;
        elsif action = 'ship' and reg.shippedat is null then
            if reg.producedat is null then raise exception '409:제작 완료 후 발송할 수 있어요.'; end if;
            update addresses set shippedat = greatest(postcard.now_ms(), producedat) where orderid = target;
        end if;
    end if;

    select coalesce(jsonb_agg(
        jsonb_build_object('orderId',o.orderid,'senderName',o.sendername,'receiverName',o.receivername,'status',o.status,
            'fulfillmentStatus',postcard.fulfillment_status(o.status,a.orderid is not null,a.producedat,a.shippedat),
            'createdAt',postcard.iso_ms(o.createdat),'paymentUpdatedAt',postcard.iso_ms(coalesce(o.paymentupdatedat,p.approvedat,o.recordedpaidat)),
            'paidAt',postcard.iso_ms(coalesce(p.approvedat,o.recordedpaidat)),'readyAt',postcard.iso_ms(a.readyat),
            'producedAt',postcard.iso_ms(a.producedat),'shippedAt',postcard.iso_ms(a.shippedat))
        || case when n.orderid is null then '{}'::jsonb else
            jsonb_build_object('postcardNumber',jsonb_build_object('day',n.day,'sequence',n.sequence)) end
        || case when target is null then '{}'::jsonb else jsonb_build_object(
            'message',o.message,'postcode',a.postcode,'baseAddress',a.baseaddress,'detailAddress',a.detailaddress) end
        order by (o.status = 'paid' and a.orderid is not null and a.producedat is null) desc,
            case when a.producedat is null then a.readyat end asc nulls last, o.orderordinal
    ),'[]'::jsonb) into summary
    from orders o left join addresses a using (orderid) left join order_approvals p using (orderid)
    left join postcard_numbers n using (orderid) where target is null or o.orderid = target;
    if target is null then return jsonb_build_object('orders',summary); end if;
    if jsonb_array_length(summary) = 0 then raise exception '404:주문을 찾을 수 없어요.'; end if;
    return jsonb_build_object('order',summary -> 0);
end
$$;

create or replace function postcard.order_request(method text, route text, payload jsonb, bearer text)
returns jsonb language plpgsql set search_path = pg_catalog, postcard, pg_temp
as $$
declare
    row_data orders;
    is_registered boolean;
    response jsonb;
    next_status text;
    postcode_value text;
    base text;
    detail text;
    heading text;
    description_value text;
begin
    if method = 'POST' and route = '/api/mock-payment' then perform pg_advisory_xact_lock(480116, 1); end if;
    perform postcard.settle_due();
    if route = '/api/orders' and method = 'POST' then return postcard.create_order(payload); end if;
    if route ~ '^/api/admin/orders(/|$)' then return postcard.admin_order_request(method, route, payload); end if;
    if not ((method = 'GET' and route in ('/api/order','/api/address','/api/gift-address')) or
            (method = 'POST' and route in ('/api/address','/api/mock-payment','/api/order/save-link',
                '/api/order/gift-message','/api/order/recipient-link-copied'))) then
        raise exception '404:요청 경로를 확인해 주세요.';
    end if;
    if bearer is null or bearer !~ '^[0-9a-f]{64}$' then raise exception '401:유효한 링크로 다시 열어 주세요.'; end if;

    if route = '/api/gift-address' then
        select jsonb_build_object('registered',a.orderid is not null) ||
            case when g.orderid is null then '{}'::jsonb else
                jsonb_build_object('giftMessage',jsonb_build_object('title',g.title,'description',g.description)) end
        into response from address_links l join orders o using (orderid)
        left join addresses a using (orderid) left join gift_messages g on g.orderid = l.orderid and a.orderid is null
        where l.sharetoken = bearer and o.status = 'paid';
        if not found then raise exception '404:주소 입력 링크를 찾을 수 없어요.'; end if;
        return response;
    end if;

    if route = '/api/address' then
        if method = 'GET' then
            select o.* into row_data from orders o left join address_links l using (orderid)
                where o.ownertoken = bearer or l.sharetoken = bearer;
        else
            select o.* into row_data from orders o left join address_links l using (orderid)
                where o.ownertoken = bearer or l.sharetoken = bearer for update of o;
        end if;
        if not found then raise exception '404:주소 입력 링크를 찾을 수 없어요.'; end if;
        if row_data.status <> 'paid' then raise exception '409:결제 완료 후 주소를 등록할 수 있어요.'; end if;
        if method = 'GET' then
            return jsonb_build_object('registered', exists (select from addresses where orderid = row_data.orderid));
        end if;
        if jsonb_typeof(payload) is distinct from 'object' or
            not (payload ?& array['postcode','baseAddress','detailAddress']) or
            payload - array['postcode','baseAddress','detailAddress'] <> '{}' or
            exists (select from jsonb_each(payload) where jsonb_typeof(value) <> 'string'
                or (value #>> '{}') ~ '[[:cntrl:]]') then raise exception '400:입력한 내용을 확인해 주세요.'; end if;
        postcode_value := payload ->> 'postcode';
        base := btrim(payload ->> 'baseAddress');
        detail := btrim(payload ->> 'detailAddress');
        if postcode_value !~ '^[0-9]{5}$' then raise exception '400:우편번호 5자리를 확인해 주세요.'; end if;
        if base = '' or char_length(payload ->> 'baseAddress') > 200 or char_length(payload ->> 'detailAddress') > 160 then
            raise exception '400:입력한 내용을 확인해 주세요.';
        end if;
        insert into addresses(orderid,postcode,baseaddress,detailaddress,readyat)
            values (row_data.orderid,postcode_value,base,detail,postcard.now_ms()) on conflict (orderid) do nothing;
        if found then
            insert into inbox_messages(orderid,type,createdat) values (row_data.orderid,'address',postcard.iso_ms(postcard.now_ms()))
                on conflict (orderid,type) do nothing;
        end if;
        return '{"registered":true}'::jsonb;
    end if;

    if method = 'GET' then
        select * into row_data from orders where ownertoken = bearer;
    else
        select * into row_data from orders where ownertoken = bearer for update;
    end if;
    if not found then raise exception '404:주문을 찾을 수 없어요.'; end if;
    if route = '/api/order' then return postcard.owner_order(row_data); end if;
    if route = '/api/mock-payment' then
        if jsonb_typeof(payload) is distinct from 'object' or
            payload - 'outcome' <> '{}' or jsonb_typeof(payload -> 'outcome') is distinct from 'string' then
            raise exception '400:결제 결과를 확인해 주세요.';
        end if;
        next_status := case payload ->> 'outcome' when 'approve' then 'paid' when 'delay' then 'processing'
            when 'fail' then 'failed' when 'cancel' then 'cancelled' end;
        if next_status is null then raise exception '400:결제 결과를 확인해 주세요.'; end if;
        if row_data.status in ('paid','processing') then return jsonb_build_object('status',row_data.status); end if;
        if next_status = 'paid' then perform postcard.mark_paid(row_data.orderid);
        elsif next_status <> row_data.status then
            update orders set status = next_status, paymentupdatedat = postcard.now_ms(),
                dueat = case when next_status = 'processing' then postcard.now_ms() + 2000 end
                where orderid = row_data.orderid;
        end if;
        return jsonb_build_object('status', next_status);
    end if;

    if row_data.status <> 'paid' then raise exception '409:결제 완료 후 이용해 주세요.'; end if;
    if route in ('/api/order/save-link','/api/order/recipient-link-copied') and payload is distinct from '{}'::jsonb then
        raise exception '400:요청 항목을 확인해 주세요.';
    end if;
    if route = '/api/order/recipient-link-copied' then
        update address_links set recipientlinkcopied = 1 where orderid = row_data.orderid and recipientlinkcopied = 0;
        return '{"recipientLinkCopied":true}'::jsonb;
    end if;
    is_registered := exists (select from addresses where orderid = row_data.orderid);
    if route = '/api/order/save-link' then
        return case when is_registered then '{"registered":true}'::jsonb else '{"created":false}'::jsonb end;
    end if;
    if is_registered then raise exception '409:주소 등록 후에는 깜짝 문구를 바꿀 수 없어요.'; end if;
    if jsonb_typeof(payload) is distinct from 'object' or
        payload - array['title','description'] <> '{}' or not (payload ?& array['title','description']) or
        exists (select from jsonb_each(payload) where jsonb_typeof(value) <> 'string') then
        raise exception '400:깜짝 문구의 내용을 확인해 주세요.';
    end if;
    heading := btrim(payload ->> 'title');
    description_value := btrim(replace(payload ->> 'description', E'\r\n', E'\n'), E' \n');
    if heading !~ '[^[:space:]]' or description_value !~ '[^[:space:]]' or
        (payload ->> 'title') ~ '[[:cntrl:]]' or
        replace(replace(payload ->> 'description', E'\r\n', E'\n'), E'\n', '') ~ '[[:cntrl:]]' or
        (heading || description_value) ~ U&'[\2028\2029]' then raise exception '400:깜짝 문구의 내용을 확인해 주세요.'; end if;
    if heading = '보내고 싶은 선물이 있어요.' and description_value = '깜짝 선물을 받을 주소를 입력해 주세요.' then
        delete from gift_messages where orderid = row_data.orderid;
    else
        insert into gift_messages(orderid,title,description) values (row_data.orderid,heading,description_value)
            on conflict (orderid) do update set title=excluded.title, description=excluded.description;
    end if;
    return jsonb_build_object('giftMessage', jsonb_build_object('title',heading,'description',description_value));
end
$$;
