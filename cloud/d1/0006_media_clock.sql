-- A concurrent attachment can change the set that a device must preserve.
CREATE TRIGGER cloud_media_insert_revision AFTER INSERT ON cloud_media BEGIN
  UPDATE cloud_item_clocks SET revision=revision+1 WHERE workspace=new.workspace;
END;
CREATE TRIGGER cloud_media_state_revision AFTER UPDATE OF state ON cloud_media
WHEN old.state<>new.state BEGIN
  UPDATE cloud_item_clocks SET revision=revision+1 WHERE workspace=new.workspace;
END;
CREATE TRIGGER cloud_media_delete_revision AFTER DELETE ON cloud_media BEGIN
  UPDATE cloud_item_clocks SET revision=revision+1 WHERE workspace=old.workspace;
END;
