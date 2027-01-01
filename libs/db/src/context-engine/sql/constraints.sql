CREATE EXTENSION IF NOT EXISTS btree_gist;
--> statement-breakpoint
ALTER TABLE public.context_adoptions ADD EXCLUDE USING gist (
    workspace_id WITH =, document_id WITH =, tstzrange(accepted_at, replaced_at, '[)') WITH &&
  );
