import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'

import { expect, it } from 'vitest'

const dbPackage = createRequire(new URL('../../libs/db/package.json', import.meta.url))
const { PGlite } = dbPackage('@electric-sql/pglite')

it('普通角色在只读事务中执行九条 Splinter 规则，区分正常对象与异常对象', async () => {
  const sql = await readFile(new URL('../dev/splinter.sql', import.meta.url), 'utf8')
  const pg = new PGlite()
  try {
    await pg.exec(`
      CREATE ROLE inspector;
      CREATE TABLE parent (id integer PRIMARY KEY);
      CREATE TABLE healthy (id integer PRIMARY KEY, parent_id integer REFERENCES parent);
      CREATE INDEX healthy_fk ON healthy(parent_id, id);
      CREATE TABLE pair (a int, b int, PRIMARY KEY(a, b));
      CREATE TABLE reversed (id int PRIMARY KEY, a int, b int, FOREIGN KEY(a,b) REFERENCES pair);
      CREATE INDEX reversed_fk ON reversed(b, a, id);
      CREATE TABLE included (id int PRIMARY KEY, a int, b int, FOREIGN KEY(a,b) REFERENCES pair);
      CREATE INDEX included_fk ON included(a) INCLUDE (b);
      CREATE TABLE partial_fk (id int PRIMARY KEY, parent_id int REFERENCES parent);
      CREATE INDEX active_only ON partial_fk(parent_id) WHERE id > 100;
      CREATE TABLE nullable_fk (id int PRIMARY KEY, "owner id" int REFERENCES parent);
      CREATE INDEX non_null_owner ON nullable_fk("owner id") WHERE "owner id" IS NOT NULL;
      CREATE TABLE distinct_columns (id int PRIMARY KEY, col_a int, col_b int);
      CREATE INDEX col_a ON distinct_columns(col_a);
      CREATE INDEX col_b ON distinct_columns(col_b);
      CREATE TABLE child (parent_id integer REFERENCES parent, item regconfig, value integer)
        WITH (autovacuum_enabled=false);
      CREATE INDEX value ON child(value);
      CREATE INDEX "second ON index" ON child(value);
      CREATE POLICY offline ON child USING (true);
      CREATE TABLE restricted (id integer PRIMARY KEY);
      ALTER TABLE restricted ENABLE ROW LEVEL SECURITY;
      CREATE TABLE overlapping (id integer PRIMARY KEY);
      ALTER TABLE overlapping ENABLE ROW LEVEL SECURITY;
      CREATE POLICY one ON overlapping FOR SELECT TO inspector USING (id = 1);
      CREATE POLICY two ON overlapping FOR SELECT TO inspector USING (id = 2);
      CREATE FUNCTION sample() RETURNS int LANGUAGE sql AS 'SELECT 1';
      BEGIN READ ONLY;
      SET LOCAL ROLE inspector;
      SET LOCAL search_path = pg_catalog;
    `)
    const { rows } = await pg.query(sql)
    expect(rows.map((row) => [row.id, row.metadata.name])).toEqual([
      ['0001', 'child'],
      ['0001', 'included'],
      ['0001', 'partial_fk'],
      ['0004', 'child'],
      ['0006', 'overlapping'],
      ['0007', 'child'],
      ['0008', 'restricted'],
      ['0009', 'child'],
      ['0011', 'sample'],
      ['0018', 'child'],
      ['0030', 'child'],
    ])
  } finally {
    await pg.close()
  }
})
