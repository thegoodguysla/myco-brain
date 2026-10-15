-- Portable Memory: extension placement (run as a superuser, before 0001)
--
-- The memory functions run with an empty search_path and name every extension
-- object by schema: extensions.vector, extensions.digest, extensions.crypt,
-- extensions.gen_random_uuid. This file makes that true in any database:
--
--   * an empty database: creates the schema `extensions` and installs
--     pgcrypto and pgvector there;
--   * a database where either extension already lives in another schema (the
--     Myco engine migrations install both into public): moves it into
--     `extensions` with ALTER EXTENSION ... SET SCHEMA. Both are relocatable.
--     Existing columns, indexes, defaults and operators are bound by object id,
--     so nothing that already uses them changes;
--   * either way: grants USAGE on `extensions` to PUBLIC and appends
--     `extensions` to this database's search_path, so code that names the
--     objects without a schema (`::vector`, `<=>`, `crypt(...)`, the engine's
--     own migrations and queries) keeps resolving them. This is the layout
--     Supabase uses by default.
--
-- Effect on an engine that is already running: the database search_path
-- applies to NEW sessions. Restart the engine (or recycle its pool) after
-- applying this file to a database it is using. A role-level search_path
-- (ALTER ROLE ... SET search_path) overrides the database one; such a role
-- needs `extensions` added to its own setting.
--
-- Idempotent: applying it again, or to a database already laid out this way,
-- changes nothing. Needs a superuser (or the owner of both extensions and the
-- database); 0001 refuses to run until the layout is in place.

create schema if not exists extensions;
grant usage on schema extensions to public;

do $$
declare
  ext text;
  current_schema_name text;
begin
  foreach ext in array array['pgcrypto', 'vector'] loop
    select ns.nspname into current_schema_name
    from pg_extension e join pg_namespace ns on ns.oid = e.extnamespace
    where e.extname = ext;
    if current_schema_name is null then
      execute format('create extension %I with schema extensions', ext);
    elsif current_schema_name <> 'extensions' then
      execute format('alter extension %I set schema extensions', ext);
      raise notice 'moved extension % from schema % to extensions', ext, current_schema_name;
    end if;
  end loop;
end $$;

-- Append `extensions` to the database search_path unless it is already there.
-- With no database-level setting, the server default ("$user", public) is the
-- starting point.
do $$
declare
  existing text;
  wanted text;
begin
  select substring(cfg from '^search_path=(.*)$') into existing
  from pg_db_role_setting s
  cross join lateral unnest(s.setconfig) cfg
  where s.setdatabase = (select oid from pg_database where datname = current_database())
    and s.setrole = 0
    and cfg like 'search_path=%';
  if existing is null then
    wanted := '"$user", public, extensions';
  elsif existing ~* '(^|,)\s*"?extensions"?\s*(,|$)' then
    return;
  else
    wanted := existing || ', extensions';
  end if;
  execute format('alter database %I set search_path = %s', current_database(), wanted);
  raise notice 'database % search_path is now %', current_database(), wanted;
end $$;
