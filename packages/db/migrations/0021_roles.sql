-- Four roles in place of two. Whoever could do everything still can, and the others keep working.
ALTER TABLE member DROP CONSTRAINT member_role_check;
UPDATE member SET role = CASE role WHEN 'owner' THEN 'admin' ELSE 'editor' END;
ALTER TABLE member ADD CHECK (role IN ('viewer', 'editor', 'maintainer', 'admin'));
ALTER TABLE invite DROP CONSTRAINT invite_role_check;
UPDATE invite SET role = CASE role WHEN 'owner' THEN 'admin' ELSE 'editor' END;
ALTER TABLE invite ADD CHECK (role IN ('viewer', 'editor', 'maintainer', 'admin'));

-- Whoever asked for a run owns it, until they hand it over. While it is locked, only they can steer it.
ALTER TABLE run ADD COLUMN owner_id uuid REFERENCES person;
ALTER TABLE run ADD COLUMN locked boolean NOT NULL DEFAULT false;
UPDATE run SET owner_id = e.actor_id::uuid FROM event e
WHERE e.session_id = run.session_id AND e.seq = run.request_seq AND e.actor_type = 'person';
