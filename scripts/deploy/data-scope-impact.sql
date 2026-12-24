-- 使用 psql -X -v ON_ERROR_STOP=1 运行。仅在切换前（尚无单项覆盖时）对照旧角色默认授权。
-- 输出操作的行级范围上限。本人归属始终保留，部门数组只列非本人分支。
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT to_regclass('public.user_departments') IS NOT NULL AS has_departments \gset
WITH bindings AS MATERIALIZED (
  SELECT u.id AS user_id, r.id AS role_id, r.permissions, r.data_scope
  FROM "user" u
  JOIN user_roles ur ON ur.user_id = u.id
  JOIN roles r ON r.id = ur.role_id
  WHERE u.deleted_at IS NULL AND NOT u.is_super_admin AND u.status = 'active'
    AND r.deleted_at IS NULL AND r.status = 'active'
), departments_per_role AS (
\if :has_departments
  SELECT b.user_id, b.role_id, d.id AS department_id
  FROM bindings b
  JOIN user_departments ud ON ud.user_id = b.user_id
  JOIN departments home ON home.id = ud.department_id AND home.deleted_at IS NULL
  JOIN departments d ON d.deleted_at IS NULL AND
    (d.id = home.id OR (b.data_scope = 'DEPT_AND_CHILDREN'
      AND home.id::text = ANY(string_to_array(d.ancestors, '/'))))
  WHERE b.data_scope IN ('DEPT_ONLY','DEPT_AND_CHILDREN')
  UNION ALL
  SELECT b.user_id, b.role_id, d.id
  FROM bindings b
  JOIN role_departments rd ON rd.role_id = b.role_id
  JOIN departments d ON d.id = rd.department_id AND d.deleted_at IS NULL
  WHERE b.data_scope = 'CUSTOM'
\else
  SELECT NULL::uuid AS user_id, NULL::uuid AS role_id, NULL::uuid AS department_id WHERE false
\endif
), coverage AS (
  SELECT b.user_id, p.action, bool_or(b.data_scope = 'ALL') AS unrestricted,
    coalesce(array_agg(DISTINCT d.department_id ORDER BY d.department_id)
      FILTER (WHERE d.department_id IS NOT NULL), '{}'::uuid[]) AS ids
  FROM bindings b
  LEFT JOIN departments_per_role d USING (user_id,role_id)
  -- 为每份角色额外保留一条旧口径，即便角色本身没有任何权限。
  CROSS JOIN LATERAL unnest(array_append(b.permissions,NULL::text)) p(action)
  GROUP BY b.user_id, p.action
)
SELECT old.user_id, current.action,
  CASE WHEN old.unrestricted THEN 'ALL' WHEN cardinality(old.ids) = 0 THEN 'SELF' ELSE 'DEPT_SET' END AS old_scope,
  CASE WHEN NOT old.unrestricted THEN old.ids END AS old_departments,
  CASE WHEN cardinality(current.ids) = 0 THEN 'SELF' ELSE 'DEPT_SET' END AS new_scope,
  current.ids AS new_departments
FROM coverage old JOIN coverage current USING (user_id)
WHERE old.action IS NULL AND current.action IS NOT NULL AND NOT current.unrestricted
  AND (old.unrestricted OR old.ids <> current.ids)
ORDER BY old.user_id, current.action;
COMMIT;
