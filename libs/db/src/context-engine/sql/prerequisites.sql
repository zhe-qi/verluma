CREATE FUNCTION public.context_nonblank(value text) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT btrim(value, U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF') <> ''
$$;
--> statement-breakpoint
CREATE TYPE context_span AS (
  start_offset integer, end_offset integer, start_line integer, end_line integer
);
