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
    select jsonb_build_object('senderName',row_data.sendername,'receiverName',row_data.receivername,'shareToken',l.sharetoken,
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
    sender_display text;
    default_title text;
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
        select case when a.orderid is null then jsonb_build_object('registered',false,'senderName',o.sendername)
                    else '{"registered":true}'::jsonb end ||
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
            if exists (select from addresses where orderid = row_data.orderid) then return '{"registered":true}'::jsonb; end if;
            return jsonb_build_object('registered',false,'senderName',row_data.sendername);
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
    sender_display := btrim(row_data.sendername);
    default_title := case when sender_display='' then ''
        when right(sender_display,1)='님' then sender_display || '이 '
        else sender_display || '님이 ' end || '보내고 싶은 선물이 있어요.';
    -- A client opened before the upgrade may still save the former default pair.
    if (heading=default_title and description_value='선물을 받을 주소를 입력해 주세요.')
        or (heading='보내고 싶은 선물이 있어요.' and description_value='깜짝 선물을 받을 주소를 입력해 주세요.') then
        delete from gift_messages where orderid = row_data.orderid;
    else
        insert into gift_messages(orderid,title,description) values (row_data.orderid,heading,description_value)
            on conflict (orderid) do update set title=excluded.title, description=excluded.description;
    end if;
    return jsonb_build_object('giftMessage', jsonb_build_object('title',heading,'description',description_value));
end
$$;
