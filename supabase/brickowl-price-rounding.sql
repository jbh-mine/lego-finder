-- LEGO-only follow-up for existing installations. No data, grants, or other functions change.
-- Brick Owl rounds averages to two decimals and extrema to three.
begin;
create or replace function lego_market.owl_valid_summary(p_summary jsonb)
returns boolean language plpgsql immutable set search_path='' as $$
declare v jsonb; c text; k text; fields text[]:=array['salesAverage6m','salesMin6m','salesMax6m','salesAverage2y','salesMin2y','salesMax2y','askingAverage','askingMin','askingMax','askingLots','askingUnits'];
begin
  if jsonb_typeof(p_summary) is distinct from 'object' or not(p_summary ?& array['new','used'])
    or exists(select 1 from jsonb_object_keys(p_summary) x where x not in ('new','used')) then return false; end if;
  foreach c in array array['new','used'] loop
    v:=p_summary->c;
    if jsonb_typeof(v) is distinct from 'object' or not(v ?& fields)
      or exists(select 1 from jsonb_object_keys(v) x where not(x=any(fields))) then return false; end if;
    foreach k in array fields loop
      if v->k <> 'null'::jsonb then
        if jsonb_typeof(v->k)<>'number' then return false; end if;
        if k in ('askingLots','askingUnits') then
          if (v->>k)!~'^[0-9]+$' or (v->>k)::numeric>2147483647 then return false; end if;
        elsif (v->>k)::numeric<=0 or (v->>k)::numeric>9007199254740991 then return false;
        end if;
      end if;
    end loop;
    -- Provider averages have two decimals; extrema can have three. Preserve both
    -- and allow only the average's half-cent rounding error, never inverted extrema.
    if (v->>'salesMin6m')::numeric>(v->>'salesMax6m')::numeric
      or (v->>'salesAverage6m')::numeric<(v->>'salesMin6m')::numeric-0.005
      or (v->>'salesAverage6m')::numeric>(v->>'salesMax6m')::numeric+0.005
      or (v->>'salesMin2y')::numeric>(v->>'salesMax2y')::numeric
      or (v->>'salesAverage2y')::numeric<(v->>'salesMin2y')::numeric-0.005
      or (v->>'salesAverage2y')::numeric>(v->>'salesMax2y')::numeric+0.005
      or (v->>'askingMin')::numeric>(v->>'askingMax')::numeric
      or (v->>'askingAverage')::numeric<(v->>'askingMin')::numeric-0.005
      or (v->>'askingAverage')::numeric>(v->>'askingMax')::numeric+0.005 then return false; end if;
  end loop;
  return true;
exception when others then return false;
end $$;
commit;
