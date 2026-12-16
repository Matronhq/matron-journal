// Revisions advance when a material write happens, even if a later write
// restores the old values. Completion, status, and new missions do not
// change any existing launch scope.
export function installProjectLaunchSchema(db) {
  db.transaction(() => {
    const backfill = !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mission_planned_checks'").get()
    db.exec(`
      CREATE TABLE IF NOT EXISTS project_launch_versions(
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        version INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS project_launch_proposals(
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        mission_id TEXT NOT NULL REFERENCES mission_continuation(mission_id) ON DELETE CASCADE,
        target_device_id INTEGER NOT NULL,
        source_convo_id TEXT NOT NULL,
        source_device_id INTEGER NOT NULL,
        scope TEXT NOT NULL,
        revision INTEGER NOT NULL,
        PRIMARY KEY(project_id,mission_id,target_device_id)
      );
      CREATE INDEX IF NOT EXISTS idx_launch_proposal_mission ON project_launch_proposals(mission_id);
      CREATE TABLE IF NOT EXISTS project_launch_grants(
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id),
        actor_device_id INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        retired_at INTEGER,
        idem_key TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        entries TEXT NOT NULL,
        UNIQUE(project_id,actor_device_id,idem_key)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_active_launch_grant ON project_launch_grants(project_id) WHERE retired_at IS NULL;
      CREATE TABLE IF NOT EXISTS project_launch_revocations(
        grant_id TEXT PRIMARY KEY REFERENCES project_launch_grants(id) ON DELETE CASCADE,
        actor_device_id INTEGER NOT NULL,
        version INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS project_launch_claims(
        token TEXT PRIMARY KEY,
        grant_id TEXT NOT NULL REFERENCES project_launch_grants(id) ON DELETE CASCADE,
        spawn_id TEXT NOT NULL,
        mission_id TEXT NOT NULL,
        mission_num INTEGER NOT NULL,
        target_device_id INTEGER NOT NULL,
        revision INTEGER NOT NULL,
        claimed_at INTEGER NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('claimed','reserved','started','failed','released')),
        error_code TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_launch_claim_spawn ON project_launch_claims(spawn_id);
      CREATE INDEX IF NOT EXISTS idx_launch_claim_grant ON project_launch_claims(grant_id,claimed_at);
      CREATE TABLE IF NOT EXISTS mission_planned_checks(
        item_id TEXT PRIMARY KEY,
        mission_id TEXT NOT NULL REFERENCES mission_continuation(mission_id) ON DELETE CASCADE
      );
      CREATE TRIGGER IF NOT EXISTS launch_proposal_added AFTER INSERT ON project_launch_proposals BEGIN
        INSERT INTO project_launch_versions(project_id,version) VALUES(NEW.project_id,1)
        ON CONFLICT(project_id) DO UPDATE SET version=version+1;
      END;
      CREATE TRIGGER IF NOT EXISTS launch_proposal_revised AFTER UPDATE OF revision ON project_launch_proposals BEGIN
        UPDATE project_launch_versions SET version=version+1 WHERE project_id=NEW.project_id;
      END;
      CREATE TRIGGER IF NOT EXISTS launch_project_material AFTER UPDATE OF title,body,merged_into ON projects
      WHEN OLD.title IS NOT NEW.title OR OLD.body IS NOT NEW.body OR OLD.merged_into IS NOT NEW.merged_into BEGIN
        UPDATE project_launch_proposals SET revision=revision+1 WHERE project_id IN (NEW.id,NEW.merged_into);
      END;
      CREATE TRIGGER IF NOT EXISTS launch_mission_material AFTER UPDATE OF title,body,name,project_id ON missions
      WHEN OLD.title IS NOT NEW.title OR OLD.body IS NOT NEW.body OR OLD.name IS NOT NEW.name OR OLD.project_id IS NOT NEW.project_id BEGIN
        UPDATE project_launch_proposals SET revision=revision+1
        WHERE mission_id=NEW.id OR (OLD.project_id IS NOT NEW.project_id AND mission_id IN (
          SELECT mission_id FROM mission_prerequisites WHERE prerequisite_mission_id=NEW.id
        ));
      END;
      CREATE TRIGGER IF NOT EXISTS launch_check_material AFTER UPDATE OF title,body,mission_id,kind ON items
      WHEN OLD.title IS NOT NEW.title OR OLD.body IS NOT NEW.body OR OLD.mission_id IS NOT NEW.mission_id OR OLD.kind IS NOT NEW.kind BEGIN
        UPDATE project_launch_proposals SET revision=revision+1 WHERE mission_id IN (
          SELECT mission_id FROM mission_planned_checks WHERE item_id=NEW.id
          UNION SELECT mission_id FROM mission_prerequisites WHERE check_item_id=NEW.id
        );
      END;
      CREATE TRIGGER IF NOT EXISTS launch_check_removed AFTER DELETE ON items BEGIN
        UPDATE project_launch_proposals SET revision=revision+1
          WHERE mission_id=(SELECT mission_id FROM mission_planned_checks WHERE item_id=OLD.id);
        DELETE FROM mission_planned_checks WHERE item_id=OLD.id;
      END;
      CREATE TRIGGER IF NOT EXISTS launch_dependency_added AFTER INSERT ON mission_prerequisites BEGIN
        UPDATE project_launch_proposals SET revision=revision+1 WHERE mission_id=NEW.mission_id;
      END;
      CREATE TRIGGER IF NOT EXISTS launch_dependency_changed AFTER UPDATE ON mission_prerequisites
      WHEN OLD.mission_id IS NOT NEW.mission_id OR OLD.prerequisite_mission_id IS NOT NEW.prerequisite_mission_id
        OR OLD.gate IS NOT NEW.gate OR OLD.check_item_id IS NOT NEW.check_item_id BEGIN
        UPDATE project_launch_proposals SET revision=revision+1 WHERE mission_id IN (OLD.mission_id,NEW.mission_id);
      END;
      CREATE TRIGGER IF NOT EXISTS launch_dependency_removed AFTER DELETE ON mission_prerequisites BEGIN
        UPDATE project_launch_proposals SET revision=revision+1 WHERE mission_id=OLD.mission_id;
      END;
      CREATE TRIGGER IF NOT EXISTS launch_claim_progress AFTER UPDATE OF state,child_convo_id,claim_token ON agent_spawn_requests
      WHEN OLD.claim_token IS NOT NULL BEGIN
        UPDATE project_launch_claims SET state=CASE
          WHEN NEW.claim_token IS NULL THEN 'released'
          WHEN NEW.state='started' THEN 'started'
          WHEN NEW.state='failed' THEN 'failed'
          WHEN NEW.child_convo_id IS NOT NULL THEN 'reserved'
          ELSE 'claimed' END
        WHERE token=OLD.claim_token;
      END;
    `)
    if (!db.prepare('PRAGMA table_info(project_launch_claims)').all().some(({ name }) => name === 'error_code')) {
      db.exec('ALTER TABLE project_launch_claims ADD COLUMN error_code TEXT')
    }
    if (backfill) db.exec(`
      INSERT OR IGNORE INTO mission_planned_checks(item_id,mission_id)
      SELECT json_extract(c.value,'$.id'), mc.mission_id FROM project_intakes i,
        json_each(i.result,'$.outcomes') m, json_each(m.value,'$.checks') c
      JOIN mission_continuation mc ON mc.mission_id=json_extract(m.value,'$.id')
      JOIN items item ON item.id=json_extract(c.value,'$.id')
    `)
  }).immediate()
}
