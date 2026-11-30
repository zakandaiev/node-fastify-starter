-- idx_users_avatar_key serves the storage cleanup: it asks which keys of a batch a user still names.
ALTER TABLE users ADD KEY idx_users_avatar_key (avatar_key);
