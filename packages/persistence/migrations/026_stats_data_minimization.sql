-- Historical roles are not part of activity reports. Keep them only on open
-- presences, where they are needed for exact eligibility/configuration changes.
-- A database trigger covers every closure path, including older rolling replicas.
CREATE FUNCTION stats_minimize_closed_roles() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.ended_at IS NOT NULL THEN NEW.current_roles := '{}'::text[]; END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER stats_closed_roles BEFORE INSERT OR UPDATE OF ended_at,current_roles
ON stats_voice_segments FOR EACH ROW EXECUTE FUNCTION stats_minimize_closed_roles();
REVOKE ALL ON FUNCTION stats_minimize_closed_roles() FROM PUBLIC;

-- FORCE RLS applies to the migration owner too. Read globally, then update each
-- tenant using its own write context. Never touch times, facts or derived totals.
DO $$
DECLARE gid text;
  previous_guild text := current_setting('app.guild_id',true);
  previous_scope text := current_setting('app.stats_scope',true);
BEGIN
  PERFORM set_config('app.stats_scope','global',true);
  FOR gid IN SELECT DISTINCT guild_id FROM public.stats_voice_segments
    WHERE ended_at IS NOT NULL AND cardinality(current_roles)>0 LOOP
    PERFORM set_config('app.guild_id',gid,true);
    UPDATE public.stats_voice_segments SET current_roles='{}'::text[]
      WHERE guild_id=gid AND ended_at IS NOT NULL AND cardinality(current_roles)>0;
  END LOOP;
  PERFORM set_config('app.guild_id',COALESCE(previous_guild,''),true);
  PERFORM set_config('app.stats_scope',COALESCE(previous_scope,''),true);
END;
$$;
