import { POSTGRES_SESSION } from "@opscrew/core";
import { shellQuote } from "@opscrew/iac-templates";

/**
 * Fingerprint the app's tables, sequences and large-object contents on an isolated frozen copy.
 * PostgreSQL streams row digests in byte order; neither raw rows nor table names reach the CLI.
 * The reader checks psql and sha256sum separately so a partial catalog cannot pass as a signature.
 */
export function databaseFingerprint(id: '"$frozen"' | '"$final"'): string {
  const child = [
    "set -eu",
    `export PGOPTIONS='${POSTGRES_SESSION} -c default_transaction_read_only=off'`,
    "umask 077",
    'work="$(mktemp -d)"',
    'trap \'rm -f "$work/input" "$work/digest"; rmdir "$work"\' EXIT',
    'mkfifo "$work/input"',
    'sha256sum < "$work/input" > "$work/digest" &',
    "reader=$!",
    // Effective privileges stay limited even if an application type defines its own JSON cast.
    // The temporary login can bypass RLS for completeness and only read records. The network is isolated.
    "psql -Xq -v ON_ERROR_STOP=1 -U app -d app -c 'CREATE ROLE opscrew_content_reader LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS; GRANT pg_read_all_data TO opscrew_content_reader'",
    'psql -X -qAt -v ON_ERROR_STOP=1 -U opscrew_content_reader -d app -f - > "$work/input"',
    'wait "$reader"',
    "psql -Xq -v ON_ERROR_STOP=1 -U app -d app -c 'DROP ROLE opscrew_content_reader'",
    'cut -d " " -f 1 "$work/digest"',
  ].join("\n");
  return `docker exec -i ${id} sh -c ${shellQuote(child)} <<'OPSCREW_CONTENT_SQL'\n${CONTENT_SQL}\nOPSCREW_CONTENT_SQL`;
}

const CONTENT_SQL = `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL search_path = pg_catalog;
SET LOCAL row_security = off;
SET LOCAL timezone = 'UTC';
SET LOCAL bytea_output = 'hex';
SET LOCAL extra_float_digits = 3;
-- Compare privileges and policy definitions without relying on cluster-local OIDs.
-- PostgreSQL returns object names under a fixed search path. Newly installed extension
-- members belong to the pinned extension and are deliberately excluded.
WITH namespaces AS (
  SELECT * FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname <> 'information_schema'
), relations AS (
  SELECT c.*, n.nspname FROM pg_class c JOIN namespaces n ON n.oid=c.relnamespace
  WHERE NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid='pg_class'::regclass AND d.objid=c.oid AND d.deptype='e')
), functions AS (
  SELECT p.*, n.nspname FROM pg_proc p JOIN namespaces n ON n.oid=p.pronamespace
  WHERE NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid='pg_proc'::regclass AND d.objid=p.oid AND d.deptype='e')
), types AS (
  SELECT t.*, n.nspname FROM pg_type t JOIN namespaces n ON n.oid=t.typnamespace
  WHERE NOT (t.typcategory='A' AND t.typelem<>0)
    AND (t.typrelid=0 OR EXISTS (SELECT FROM relations r WHERE r.oid=t.typrelid))
    AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid='pg_type'::regclass AND d.objid=t.oid AND d.deptype='e')
), metadata(entry) AS (
  SELECT jsonb_build_array('role',rolname,rolsuper,rolinherit,rolcreaterole,rolcreatedb,rolcanlogin,
    rolreplication,rolbypassrls,rolconnlimit,rolvaliduntil) FROM pg_roles WHERE rolname IN ('app','app_owner','app_runtime')
  UNION ALL SELECT jsonb_build_array('membership',pg_get_userbyid(roleid),pg_get_userbyid(member),
    pg_get_userbyid(grantor),admin_option,inherit_option,set_option) FROM pg_auth_members
    WHERE pg_get_userbyid(member) IN ('app','app_owner','app_runtime')
  UNION ALL
  SELECT jsonb_build_array('schema',nspname,pg_get_userbyid(nspowner),
    ARRAY(SELECT a::text FROM unnest(nspacl) a ORDER BY a::text COLLATE "C")) FROM namespaces
  UNION ALL SELECT jsonb_build_array('database',datname,pg_get_userbyid(datdba),
    ARRAY(SELECT a::text FROM unnest(datacl) a ORDER BY a::text COLLATE "C")) FROM pg_database WHERE datname=current_database()
  UNION ALL SELECT jsonb_build_array('relation',nspname,relname,relkind,pg_get_userbyid(relowner),
    relrowsecurity,relforcerowsecurity,relreplident,ARRAY(SELECT o FROM unnest(reloptions) o ORDER BY o COLLATE "C"),ARRAY(SELECT a::text FROM unnest(relacl) a ORDER BY a::text COLLATE "C")) FROM relations
  UNION ALL SELECT jsonb_build_array('column',r.nspname,r.relname,a.attname,
    row_number() OVER(PARTITION BY r.oid ORDER BY a.attnum),format_type(a.atttypid,a.atttypmod),a.attnotnull,a.attidentity,a.attgenerated,
    CASE WHEN a.attcollation<>0 THEN a.attcollation::regcollation::text END,pg_get_expr(d.adbin,d.adrelid))
    FROM pg_attribute a JOIN relations r ON r.oid=a.attrelid
    LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum WHERE a.attnum>0 AND NOT a.attisdropped
  UNION ALL SELECT jsonb_build_array('column-acl',r.nspname,r.relname,c.attname,
    ARRAY(SELECT a::text FROM unnest(c.attacl) a ORDER BY a::text COLLATE "C"))
    FROM pg_attribute c JOIN relations r ON r.oid=c.attrelid WHERE c.attnum>0 AND NOT c.attisdropped AND c.attacl IS NOT NULL
  UNION ALL SELECT jsonb_build_array('constraint',coalesce(r.nspname,t.nspname),r.relname,t.typname,
    c.conname,c.convalidated,c.condeferrable,c.condeferred,pg_get_constraintdef(c.oid,false))
    FROM pg_constraint c LEFT JOIN relations r ON r.oid=c.conrelid LEFT JOIN types t ON t.oid=c.contypid
    WHERE r.oid IS NOT NULL OR t.oid IS NOT NULL
  UNION ALL SELECT jsonb_build_array('index',r.nspname,r.relname,pg_get_indexdef(i.indexrelid),i.indisvalid,
    i.indisready,i.indislive,i.indisreplident,i.indisclustered) FROM pg_index i JOIN relations r ON r.oid=i.indexrelid
  UNION ALL SELECT jsonb_build_array('view',nspname,relname,pg_get_viewdef(oid,false)) FROM relations WHERE relkind IN ('v','m')
  UNION ALL SELECT jsonb_build_array('type',nspname,typname,typtype,pg_get_userbyid(typowner),typnotnull,typtypmod,
    CASE WHEN typbasetype<>0 THEN typbasetype::regtype::text END,typdefault,
    ARRAY(SELECT enumlabel FROM pg_enum e WHERE e.enumtypid=t.oid ORDER BY e.enumsortorder),
    ARRAY(SELECT a::text FROM unnest(typacl) a ORDER BY a::text COLLATE "C")) FROM types t
  UNION ALL SELECT jsonb_build_array('sequence-owner',s.nspname,s.relname,r.nspname,r.relname,a.attname,d.deptype)
    FROM pg_depend d JOIN relations s ON s.oid=d.objid AND s.relkind='S'
    JOIN relations r ON r.oid=d.refobjid JOIN pg_attribute a ON a.attrelid=r.oid AND a.attnum=d.refobjsubid
    WHERE d.classid='pg_class'::regclass AND d.refclassid='pg_class'::regclass AND d.deptype IN ('a','i')
  UNION ALL SELECT jsonb_build_array('sequence',s.nspname,s.relname,q.seqtypid::regtype::text,q.seqstart,
    q.seqincrement,q.seqmax,q.seqmin,q.seqcache,q.seqcycle) FROM pg_sequence q JOIN relations s ON s.oid=q.seqrelid
  UNION ALL SELECT jsonb_build_array('policy',r.nspname,r.relname,p.polname,p.polcmd,p.polpermissive,
    ARRAY(SELECT CASE WHEN x=0 THEN 'PUBLIC' ELSE pg_get_userbyid(x)::text END AS name FROM unnest(p.polroles) x ORDER BY 1),
    pg_get_expr(p.polqual,p.polrelid),pg_get_expr(p.polwithcheck,p.polrelid))
    FROM pg_policy p JOIN relations r ON r.oid=p.polrelid
  UNION ALL SELECT jsonb_build_array('function',nspname,proname,pg_get_function_identity_arguments(oid),pg_get_userbyid(proowner),
    ARRAY(SELECT a::text FROM unnest(proacl) a ORDER BY a::text COLLATE "C"),
    CASE WHEN prokind<>'a' THEN pg_get_functiondef(oid) END) FROM functions
  UNION ALL SELECT jsonb_build_array('trigger',r.nspname,r.relname,t.tgname,t.tgenabled,pg_get_triggerdef(t.oid))
    FROM pg_trigger t JOIN relations r ON r.oid=t.tgrelid WHERE NOT t.tgisinternal
  UNION ALL SELECT jsonb_build_array('default-acl',pg_get_userbyid(d.defaclrole),n.nspname,d.defaclobjtype,
    ARRAY(SELECT a::text FROM unnest(d.defaclacl) a ORDER BY a::text COLLATE "C"))
    FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid=d.defaclnamespace
  UNION ALL SELECT jsonb_build_array('large-object',oid,pg_get_userbyid(lomowner),
    ARRAY(SELECT a::text FROM unnest(lomacl) a ORDER BY a::text COLLATE "C")) FROM pg_largeobject_metadata
)
SELECT entry::text FROM metadata ORDER BY entry::text COLLATE "C";
SELECT cmd FROM (
  SELECT n.nspname, c.relname, format(
    'SELECT %L; SELECT encode(sha256(convert_to(to_jsonb(row_value)::text, ''UTF8'')), ''hex'') COLLATE "C" AS digest FROM ONLY %I.%I AS row_value ORDER BY digest',
    encode(sha256(convert_to(format('table %I.%I', n.nspname, c.relname), 'UTF8')), 'hex'),
    n.nspname, c.relname) AS cmd
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r','m') AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
    AND (NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid = 'pg_class'::regclass
      AND d.objid = c.oid AND d.deptype = 'e') OR EXISTS (SELECT FROM pg_extension e WHERE c.oid=ANY(e.extconfig)))
  UNION ALL
  SELECT n.nspname, c.relname, format(
    'SELECT %L; SELECT last_value, is_called FROM %I.%I',
    encode(sha256(convert_to(format('sequence %I.%I', n.nspname, c.relname), 'UTF8')), 'hex'),
    n.nspname, c.relname)
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind = 'S' AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
    AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid = 'pg_class'::regclass
      AND d.objid = c.oid AND d.deptype = 'e')
) AS items ORDER BY nspname COLLATE "C", relname COLLATE "C"
\\gexec
SELECT oid, pg_get_userbyid(lomowner) FROM pg_largeobject_metadata ORDER BY oid;
SELECT loid, pageno, encode(sha256(data),'hex') FROM pg_largeobject ORDER BY loid, pageno;
COMMIT;`;
