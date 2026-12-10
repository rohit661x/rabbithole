-- Row level security already blocks these writes. Take away the default privileges too, so there are two locks, not one.
revoke insert, update, delete, truncate, references, trigger on runs, nodes, papers, lab_versions from anon, authenticated;
revoke all on usage_today from anon, authenticated;
